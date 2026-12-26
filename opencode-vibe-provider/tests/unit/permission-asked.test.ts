import { afterEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import type { BridgeResult } from "../../src/bridge.js";
import { handlePermissionAskedEvent } from "../../src/index.js";
import { SessionRegistry } from "../../src/sessions.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const registries: SessionRegistry[] = [];

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.disposeAll();
});

function permissionEvent(props: Record<string, unknown>): unknown {
  return { type: "permission.asked", properties: props };
}

function user(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("permission.asked host event", () => {
  it("does not reply to an unrelated request with no parked bridge call", () => {
    const reply = vi.fn(async () => undefined);
    const reject = vi.fn(() => false);
    const props = {
      id: "per_1",
      sessionID: "ses-other",
      source: { id: "call_do_not_touch" },
    };

    handlePermissionAskedEvent(
      { permission: { reply } },
      { rejectParkByToolCallId: reject },
      permissionEvent(props),
      props,
    );

    expect(reject).toHaveBeenCalledWith(
      "call_do_not_touch",
      expect.stringContaining("vibe-agent:"),
      "ses-other",
    );
    expect(reply).not.toHaveBeenCalled();
  });

  it("rejects a parked bridge call, verifying the session, and leaves later events alone", async () => {
    const replies: Array<{ sessionID: string; rpcId: string; result: BridgeResult }> = [];
    const stub = makeStubCreateAgent({ chunks: ["after"], holdRunTask: true });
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

    const parts: Array<{ type: string; toolCallId?: string }> = [];
    const running = registry.run({
      sessionID: "ses-1",
      cwd: "/tmp/opencode-permission-asked",
      modelId: "fake-model-a",
      prompt: [user("go")],
      tools: [{ name: "subagent", description: "spawn", inputSchema: { type: "object" } }],
      onPart: (part) => parts.push(part as { type: string; toolCallId?: string }),
    });
    await waitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    registry.handleBridgeCall("ses-1", "r1", "subagent", { task: "x" });
    const parked = await running;
    expect(parked.parked).toBe(true);
    const parkId = parts.find((part) => part.type === "tool-call")?.toolCallId;
    if (parkId === undefined) throw new Error("missing parked tool call id");

    const reply = vi.fn(async () => undefined);
    const foreign = {
      id: "per_foreign",
      sessionID: "ses-other",
      source: { id: parkId },
    };
    handlePermissionAskedEvent(
      { permission: { reply } },
      registry,
      permissionEvent(foreign),
      foreign,
    );
    expect(reply).not.toHaveBeenCalled();
    expect(replies.some((entry) => entry.rpcId === "r1")).toBe(false);

    const matched = {
      id: "per_1",
      sessionID: "ses-1",
      source: { id: parkId },
    };
    handlePermissionAskedEvent(
      { permission: { reply } },
      registry,
      permissionEvent(matched),
      matched,
    );
    expect(reply).toHaveBeenCalledWith({
      sessionID: "ses-1",
      requestID: "per_1",
      decision: "reject",
      message: expect.stringContaining("vibe-agent:"),
    });
    expect(replies.find((entry) => entry.rpcId === "r1")?.result).toMatchObject({
      ok: false,
      isError: true,
    });

    reply.mockClear();
    handlePermissionAskedEvent(
      { permission: { reply } },
      registry,
      permissionEvent(matched),
      matched,
    );
    expect(reply).not.toHaveBeenCalled();
    stub.calls.releaseRunTask?.();
  });
});

async function waitFor(assertion: () => void): Promise<void> {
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
