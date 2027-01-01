import { describe, expect, it, vi } from "vitest";
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import {
  VibeLanguageModel,
  CWD_HEADER,
  toFinishReason,
  toolSpecs,
} from "../../src/language-model.js";
import { accountReaders } from "../../src/billing.js";
import { createSemaphore } from "../../src/semaphore.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

function callOptions(
  overrides: Partial<LanguageModelV3CallOptions> = {},
): LanguageModelV3CallOptions {
  return {
    prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

describe("VibeLanguageModel", () => {
  it("doGenerate selects the model, applies thinking, and maps text and usage", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["Hel", "lo"],
      thinkingByModel: { "fake-model-b": ["low", "high"] },
    });
    const model = new VibeLanguageModel("fake-model-b", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
    });

    const result = await model.doGenerate(
      callOptions({
        headers: { [CWD_HEADER]: "/tmp/opencode-lm-cwd" },
        providerOptions: { "vibe-agent": { thinking: "high" } },
      }),
    );

    expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
    expect(result.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
    expect(result.usage.inputTokens.total).toBe(10);
    expect(result.usage.outputTokens.total).toBe(5);
    expect(stub.calls.options[0]?.projectDir).toBe("/tmp/opencode-lm-cwd");
    expect(stub.calls.setModel).toEqual(["fake-model-b"]);
    expect(stub.calls.setConfigOption).toEqual([{ configId: "thinking", value: "high" }]);
    expect(stub.calls.prompts[0]).toContain("User: hi");
    expect(stub.calls.disposed).toBe(1);
  });

  it("clamps thinking and proceeds once when a pinned config write is rejected", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
      failSetConfigOption: true,
    });
    const notices: string[] = [];
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
      onNotice: (_level, message) => notices.push(message),
    });
    const result = await model.doGenerate(
      callOptions({
        providerOptions: { "vibe-agent": { thinking: "max" } },
      }),
    );
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
    expect(stub.calls.setConfigOption).toEqual([
      { configId: "thinking", value: "high" },
    ]);
    expect(stub.calls.prompts).toHaveLength(1);
    expect(notices.some((message) => /"max".*"high"/.test(message))).toBe(true);
    expect(notices.some((message) => /rejected by vibe-acp/.test(message))).toBe(true);
  });

  it("aborts during a thinking config write without dispatching a prompt", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      thinkingByModel: { "fake-model-a": ["low", "high"] },
      holdSetConfigOption: true,
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
    });
    const controller = new AbortController();
    const running = model.doGenerate(
      callOptions({
        providerOptions: { "vibe-agent": { thinking: "high" } },
        abortSignal: controller.signal,
      }),
    );
    try {
      const deadline = Date.now() + 5_000;
      for (;;) {
        if (stub.calls.setConfigOption.length > 0) break;
        if (Date.now() > deadline) throw new Error("config write did not start");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort(new Error("stop during config write"));
      stub.calls.releaseSetConfigOption?.();
      await expect(running).rejects.toThrow(/stop during config write|abort/i);
    } finally {
      stub.calls.releaseSetConfigOption?.();
    }
    expect(stub.calls.prompts).toEqual([]);
    expect(stub.calls.disposed).toBe(1);
  });

  it("doStream emits stream-start, text parts and a finish part", async () => {
    const stub = makeStubCreateAgent({ chunks: ["a", "b"] });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
    });

    const { stream } = await model.doStream(callOptions());
    const parts: LanguageModelV3StreamPart[] = [];
    const reader = stream.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }

    expect(parts.map((part) => part.type)).toEqual([
      "stream-start",
      "text-start",
      "text-delta",
      "text-delta",
      "text-end",
      "finish",
    ]);
    const finish = parts[parts.length - 1];
    expect(finish?.type).toBe("finish");
    if (finish?.type === "finish") {
      expect(finish.finishReason.unified).toBe("stop");
      expect(finish.usage.outputTokens.total).toBe(5);
    }
    expect(stub.calls.disposed).toBe(1);
  });

  it("doStream does not spawn an agent when its signal is already aborted", async () => {
    const stub = makeStubCreateAgent({ chunks: ["never"] });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
    });
    const controller = new AbortController();
    controller.abort();

    const { stream } = await model.doStream(
      callOptions({ abortSignal: controller.signal }),
    );
    const parts: LanguageModelV3StreamPart[] = [];
    for await (const part of stream) parts.push(part);

    expect(stub.calls.creates).toBe(0);
    expect(stub.calls.options).toEqual([]);
    expect(parts.some((part) => part.type === "error")).toBe(true);
    expect(parts.at(-1)?.type).toBe("finish");
  });

  it("scales the flattened task cap from the model's context via the dep", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
      taskCharsForModel: () => 400,
    });

    await model.doGenerate(
      callOptions({
        prompt: [
          { role: "user", content: [{ type: "text", text: "z".repeat(5_000) }] },
        ],
      }),
    );

    const sent = stub.calls.prompts[0] ?? "";
    expect(sent.length).toBeLessThanOrEqual(464);
    expect(sent).toContain("[...transcript truncated...]");
  });

  it("placeholder models answer with the fix text and spawn nothing", async () => {
    const stub = makeStubCreateAgent();
    const model = new VibeLanguageModel("vibe-not-installed", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
    });

    const generated = await model.doGenerate(callOptions());
    expect(generated.content).toEqual([
      { type: "text", text: expect.stringContaining("uv tool install mistral-vibe") },
    ]);
    expect(stub.calls.options).toEqual([]);
  });

  it("propagates a failed turn and releases the semaphore slot", async () => {
    const failing = makeStubCreateAgent({ failRunTask: true });
    const semaphore = createSemaphore(1);
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore,
      createAgent: failing.createAgent,
    });
    await expect(model.doGenerate(callOptions())).rejects.toThrow(/agent exploded/);
    expect(failing.calls.disposed).toBe(1);

    const working = makeStubCreateAgent({ chunks: ["ok"] });
    const recovered = new VibeLanguageModel("fake-model-a", {
      semaphore,
      createAgent: working.createAgent,
    });
    const result = await recovered.doGenerate(callOptions());
    expect(result.content).toEqual([{ type: "text", text: "ok" }]);
  });

  it("settles an aborted call that is still queued for a slot (F1)", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const semaphore = createSemaphore(1);
    const release = await semaphore.acquire();
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore,
      createAgent: stub.createAgent,
    });
    const abort = new AbortController();
    const generated = model.doGenerate(callOptions({ abortSignal: abort.signal }));
    const { stream } = await model.doStream(callOptions({ abortSignal: abort.signal }));
    abort.abort();
    // The slot is still held: both settle without waiting for it.
    await expect(generated).rejects.toThrow(/abort/i);
    const types: string[] = [];
    for await (const part of stream) types.push(part.type);
    expect(types).toEqual(["stream-start", "error", "finish"]);
    expect(stub.calls.creates).toBe(0);

    release();
    const next = await model.doGenerate(callOptions());
    expect(next.content).toEqual([{ type: "text", text: "ok" }]);
  });

  it("relays mapped permissions through assert with save: [] and denies unmapped kinds", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const assert = vi.fn(async () => undefined);
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
      permission: { permission: { assert } },
    });
    await model.doGenerate(
      callOptions({
        headers: { "x-opencode-session-id": "ses-1", [CWD_HEADER]: "/tmp/opencode-lm-cwd" },
      }),
    );

    const handler = stub.calls.options[0]?.permissionHandler;
    if (handler === undefined) throw new Error("permissionHandler was not wired");

    const readRequest = {
      id: "req-1",
      sessionId: "sess-stub",
      dangerous: false,
      toolCall: {
        toolCallId: "tc-1",
        title: "Read a.txt",
        kind: "read",
        name: "read_file",
        rawInput: { filePath: "/tmp/opencode-lm-cwd/a.txt" },
      },
    } as never;
    await expect(handler(readRequest)).resolves.toEqual({ kind: "allow_once" });
    expect(assert).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "ses-1",
        action: "read",
        resources: ["a.txt"],
        save: [],
      }),
    );

    const unknownRequest = {
      id: "req-2",
      sessionId: "sess-stub",
      dangerous: true,
      toolCall: { toolCallId: "tc-2", title: "Fetch example.com", kind: "fetch", name: "web_fetch" },
    } as never;
    await expect(handler(unknownRequest)).resolves.toEqual({ kind: "deny" });
    expect(assert).toHaveBeenCalledTimes(1);
  });

  it("disables client fs/terminal for provider children", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
    });
    await model.doGenerate(callOptions({ headers: { [CWD_HEADER]: "/tmp/opencode-lm-cwd" } }));
    expect(stub.calls.options[0]?.handlers).toEqual({ fs: false, terminal: false });
  });
});

describe("streamed parts (R6)", () => {
  it("streams reasoning and provider-executed tool parts, and returns them as content", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["done"],
      eventsOnRun: [
        { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } },
        {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          rawInput: { pattern: "x" },
          _meta: { tool_name: "grep" },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ content: { type: "text", text: "hit" } }],
        },
      ],
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
    });

    const generated = await model.doGenerate(
      callOptions({ headers: { [CWD_HEADER]: "/tmp/opencode-lm-cwd" } }),
    );
    expect(generated.content).toMatchObject([
      { type: "reasoning", text: "thinking" },
      { type: "tool-call", toolCallId: "tc-1", toolName: "grep", providerExecuted: true },
      { type: "tool-result", toolCallId: "tc-1", result: "hit", isError: false },
      { type: "text", text: "done" },
    ]);

    const { stream } = await model.doStream(
      callOptions({ headers: { [CWD_HEADER]: "/tmp/opencode-lm-cwd" } }),
    );
    const types: string[] = [];
    for await (const part of stream) types.push(part.type);
    expect(types).toContain("reasoning-delta");
    expect(types).toContain("tool-call");
    expect(types).toContain("tool-result");
    expect(types.at(-1)).toBe("finish");
  });
});

describe("ephemeral billing gate (F7)", () => {
  it("refuses a spent allowance before dispatch when PAYG is not enabled", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      account: {
        status: "ready",
        plan: { kind: "chat", title: "Pro" },
        budget: { usagePercentage: 100, resetAt: "2099-01-01T00:00:00Z", paygEnabled: true },
      },
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
      ...accountReaders(),
      allowPayg: false,
    });
    await expect(
      model.doGenerate(callOptions({ headers: { [CWD_HEADER]: "/tmp/opencode-lm-cwd" } })),
    ).rejects.toThrow(/allowance is fully spent/);
    expect(stub.calls.prompts).toEqual([]);
  });

  it.each([
    {
      name: "refuses a spent week",
      budget: {
        usagePercentage: 50,
        paygEnabled: true,
        windows: [{ name: "week", usagePercentage: 100 }],
      },
      refused: true,
    },
    { name: "warns on a missing percentage", budget: { paygEnabled: false }, refused: false },
  ])("$name", async ({ budget, refused }) => {
    const notices: string[] = [];
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      account: { status: "ready", plan: { kind: "chat", title: "Pro" }, budget },
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      createAgent: stub.createAgent,
      ...accountReaders(),
      allowPayg: false,
      onNotice: (_level, message) => notices.push(message),
    });
    const call = model.doGenerate(
      callOptions({ headers: { [CWD_HEADER]: "/tmp/opencode-lm-cwd" } }),
    );
    if (refused) {
      await expect(call).rejects.toThrow(/weekly Vibe allowance is fully spent/);
      expect(stub.calls.prompts).toEqual([]);
      expect(notices).toEqual([]);
    } else {
      await call;
      expect(stub.calls.prompts).toHaveLength(1);
      expect(notices).toEqual([expect.stringContaining("did not report how much")]);
    }
  });
});

describe("toolSpecs", () => {
  it("reads AI SDK v3 array-form function tools by their own names", () => {
    expect(
      toolSpecs([
        {
          type: "function",
          name: "subagent",
          description: "spawn",
          inputSchema: { type: "object" },
        } as never,
        { type: "provider", name: "web_search" } as never,
      ]),
    ).toEqual([
      { name: "subagent", description: "spawn", inputSchema: { type: "object" } },
    ]);
    expect(toolSpecs(undefined)).toEqual([]);
  });
});

describe("toFinishReason", () => {
  it("maps deliberate turn ends to stop, never error/other", () => {
    for (const raw of ["end_turn", "cancelled", "refusal", "max_turn_requests"]) {
      expect(toFinishReason(raw)).toEqual({ unified: "stop", raw });
    }
    expect(toFinishReason("max_tokens")).toEqual({ unified: "length", raw: "max_tokens" });
    expect(toFinishReason("something-new")).toEqual({ unified: "other", raw: "something-new" });
  });
});
