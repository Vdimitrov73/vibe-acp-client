import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { BridgeResult } from "../../src/bridge.js";
import { SessionRegistry } from "../../src/sessions.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const registries: SessionRegistry[] = [];

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function makeRegistry(
  stub: ReturnType<typeof makeStubCreateAgent>,
  replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}>,
  onNotice?: (level: string, message: string) => void,
) {
  const registry = new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    prestart: false,
    hostTools: ["subagent", "question"],
    bridge: {
      servers: () => [],
      reply: (sessionID, rpcId, result) => replies.push({ sessionID, rpcId, result }),
    },
    ...(onNotice === undefined ? {} : { onNotice }),
  });
  registries.push(registry);
  return registry;
}

const toolSpecs = [
  { name: "subagent", description: "spawn", inputSchema: { type: "object" } },
  { name: "bash", description: "native dup", inputSchema: { type: "object" } },
  { name: "question", inputSchema: { type: "object" } },
  { name: "bad name!", inputSchema: { type: "object" } },
];

function user(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("host-tools bridge parks (R15)", () => {
  it("advertises only eligible tools, parks one call, and continues with its result", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parts: LanguageModelV3StreamPart[] = [];

    const first = registry.run({
      sessionID: "ses-1",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: (part) => parts.push(part),
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));

    // Unadvertised + native-duplicate tools never reach the model.
    registry.handleBridgeCall("ses-1", "r0", "bash", {});
    registry.handleBridgeCall("ses-1", "r1", "subagent", { task: "x" });
    const parkedResult = await first;
    expect(parkedResult.parked).toBe(true);
    expect(parkedResult.stopReason).toBe("tool_calls");
    const parkedCall = parts.find(
      (part) => part.type === "tool-call" && part.toolName === "subagent",
    );
    if (parkedCall === undefined || parkedCall.type !== "tool-call") {
      throw new Error("missing parked subagent tool call");
    }
    const parkId = parkedCall.toolCallId;
    expect(replies.map((r) => r.rpcId)).toEqual(["r0"]);
    expect(replies[0]?.result).toMatchObject({ ok: false, isError: true });

    // One park per turn: a second call while parked is refused.
    registry.handleBridgeCall("ses-1", "r2", "question", {});
    expect(replies.at(-1)).toMatchObject({ rpcId: "r2", result: { ok: false, isError: true } });

    // Release the held ACP turn; the continuation resolves the park.
    stub.calls.releaseRunTask?.();
    const continued = await registry.run({
      sessionID: "ses-1",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [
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
      ],
      tools: toolSpecs,
      onPart: (part) => parts.push(part),
    });
    expect(continued.text).toBe("after");
    expect(replies.find((r) => r.rpcId === "r1")?.result).toMatchObject({ ok: true });
    // The native result text reached Vibe through the bridge reply.
    const replyText = JSON.stringify(replies.find((r) => r.rpcId === "r1")?.result);
    expect(replyText).toContain("native result");
  });

  it("uses generation-unique bridged tool-call ids", async () => {
    const ids: string[] = [];
    for (const sessionID of ["ses-id-a", "ses-id-b"]) {
      const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
      const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
      const registry = makeRegistry(stub, replies);
      const parts: LanguageModelV3StreamPart[] = [];
      const running = registry.run({
        sessionID,
        cwd: "/tmp/opencode-host-tools",
        modelId: "fake-model-a",
        prompt: [user("go")],
        tools: toolSpecs,
        onPart: (part) => parts.push(part),
      });
      await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
      registry.handleBridgeCall(sessionID, "r1", "subagent", { task: "x" });
      const parked = await running;
      expect(parked.parked).toBe(true);
      const call = parts.find(
        (part) => part.type === "tool-call" && part.toolName === "subagent",
      );
      if (call === undefined || call.type !== "tool-call") {
        throw new Error("missing parked tool call");
      }
      ids.push(call.toolCallId);
      stub.calls.releaseRunTask?.();
    }
    expect(ids[0]).toMatch(/^host-[0-9a-f]{12}-1$/);
    expect(ids[1]).toMatch(/^host-[0-9a-f]{12}-1$/);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("refuses a park on a non-streaming call", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const running = registry.run({
      sessionID: "ses-2",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-2", "r9", "subagent", {});
    expect(replies.at(-1)).toMatchObject({ rpcId: "r9", result: { ok: false, isError: true } });
    stub.calls.releaseRunTask?.();
    await running;
  });

  it("fails the park when the session is disposed mid-park (F8)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const running = registry.run({
      sessionID: "ses-abandon",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-abandon", "r-abandon", "subagent", { task: "x" });
    const parked = await running;
    expect(parked.parked).toBe(true);

    await registry.disposeSession("ses-abandon");
    expect(replies.at(-1)).toMatchObject({
      rpcId: "r-abandon",
      result: { ok: false, isError: true },
    });
    expect(JSON.stringify(replies.at(-1)?.result)).toContain("abandoned");
  });

  it("answers a missing continuation result as failed and resumes the turn (F8)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["resumed"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const first = registry.run({
      sessionID: "ses-abandon-2",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-abandon-2", "r-late", "subagent", { task: "x" });
    await first;
    stub.calls.releaseRunTask?.();

    // Ordinary prompt instead of a continuation: no tool result for the
    // park, so the bridge gets an error reply and the turn resumes.
    const resumed = await registry.run({
      sessionID: "ses-abandon-2",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go"), user("next question")],
      tools: toolSpecs,
    });
    expect(replies.find((r) => r.rpcId === "r-late")?.result).toMatchObject({
      ok: false,
      isError: true,
    });
    expect(resumed.text).toContain("resumed");
  });

  it("tracks accepted, withdrawn and partially withdrawn steers (N6)", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly actions: readonly (readonly ["steer" | "withdraw", string])[];
      readonly expectedCancels: number;
    }> = [
      {
        name: "accepted steer cancels",
        actions: [["steer", "inbox-9"]],
        expectedCancels: 1,
      },
      {
        name: "withdrawn steer does not cancel",
        actions: [
          ["steer", "inbox-9"],
          ["withdraw", "inbox-9"],
        ],
        expectedCancels: 0,
      },
      {
        name: "one withdrawn steer of two still cancels",
        actions: [
          ["steer", "inbox-9"],
          ["steer", "inbox-10"],
          ["withdraw", "inbox-9"],
          ["withdraw", "inbox-never-recorded"],
        ],
        expectedCancels: 1,
      },
    ];

    for (const testCase of cases) {
      const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
      const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
      const registry = makeRegistry(stub, replies);
      registry.observeContext("ses-3", [{ id: "m1", role: "user" }]);
      const running = registry.run({
        sessionID: "ses-3",
        cwd: "/tmp/opencode-host-tools",
        modelId: "fake-model-a",
        prompt: [user("go")],
        tools: toolSpecs,
        onPart: () => undefined,
      });
      await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
      for (const [action, inboxId] of testCase.actions) {
        if (action === "steer") registry.steer("ses-3", inboxId);
        else registry.withdrawSteer("ses-3", inboxId);
      }
      stub.calls.releaseRunTask?.();
      await running;
      expect(stub.calls.cancels, testCase.name).toBe(testCase.expectedCancels);
    }
  });

  it("pending steers are bounded per turn (N6)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    registry.observeContext("ses-3", [{ id: "m1", role: "user" }]);
    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: () => undefined,
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    for (let i = 1; i <= 17; i += 1) registry.steer("ses-3", `inbox-${i}`);
    for (let i = 1; i <= 16; i += 1) registry.withdrawSteer("ses-3", `inbox-${i}`);
    stub.calls.releaseRunTask?.();
    await running;
    // The 17th steer was never recorded (bound 16), so withdrawing the
    // recorded sixteen leaves nothing to fire.
    expect(stub.calls.cancels).toBe(0);
  });

  it("drops retrying notices for other sessions and outside a live turn (N10)", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = makeRegistry(stub, replies);
    const parts: LanguageModelV3StreamPart[] = [];

    // No entry/no turn yet: must be a harmless no-op.
    stub.calls.fireUnknownNotification("_session/retrying", {
      sessionId: "sess-stub",
      detail: "early",
    });

    const running = registry.run({
      sessionID: "ses-3",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
      onPart: (part) => parts.push(part),
    });
    await viWaitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    stub.calls.fireUnknownNotification("_session/retrying", {
      sessionId: "some-other-session",
      detail: "not ours",
    });
    stub.calls.releaseRunTask?.();
    await running;
    const text = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part.type === "text-delta" ? part.delta : ""))
      .join("");
    expect(text).not.toContain("retrying");
  });

  it("intersects pending wakes with the request and drops already-delivered ids", async () => {
    const replies: Array<{sessionID: string; rpcId: string; result: BridgeResult}> = [];
    const notices: Array<{ level: string; message: string }> = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = makeRegistry(stub, replies, (level, message) =>
      notices.push({ level, message }),
    );
    await registry.run({
      sessionID: "ses-4",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: toolSpecs,
    });
    registry.noteWake("ses-4", "wake-1");
    const carried = registry.observeContext("ses-4", [
      { id: "m1", role: "user" },
      { id: "wake-1", role: "user" },
    ]);
    expect(carried).toEqual(["wake-1"]);
    await registry.run({
      sessionID: "ses-4",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go"), user("background done")],
      tools: toolSpecs,
      wakes: carried,
    });
    const continued = await registry.run({
      sessionID: "ses-4",
      cwd: "/tmp/opencode-host-tools",
      modelId: "fake-model-a",
      prompt: [user("go"), user("background done"), user("follow up")],
      tools: toolSpecs,
      wakes: ["wake-1"],
    });
    expect(continued.text).toBe("ok");
    expect(stub.calls.prompts.at(-1)).toBe("follow up");
    const warnings = notices.filter((notice) => notice.level === "warning");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toContain("dropped");
    expect(warnings[0]?.message).toContain("already delivered");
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
