/**
 * Unit tests for the permission manager (src/permissions).
 *
 * The ACP side is a recording host: `registerAsHandler` is exercised against a
 * fake client, and the request handler is called directly with the wire params.
 * The invariants that matter here are the ones a UI would otherwise be blamed
 * for: explicit option mapping, timeout deny, cancel-all and the rule that a
 * dangerous request is never approved without an interactive answer.
 */

import { describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import type {
  PermissionOption,
  PermissionRequest,
  PermissionToolCallSummary,
} from "../../src/core/permissions.js";
import { toSessionId, toToolCallId } from "../../src/core/types.js";
import {
  PermissionError,
  PermissionManager,
  classifyOption,
  isDangerousPermissionOption,
  isDangerousRequest,
  pickAutoAllowOption,
  type PermissionHandlerHost,
  type PermissionManagerEvent,
} from "../../src/permissions/index.js";

interface OptionInput {
  readonly optionId: string;
  readonly name?: string;
  readonly kind?: acp.PermissionOptionKind;
}

interface RequestInput {
  readonly options?: readonly OptionInput[];
  readonly toolKind?: acp.ToolKind;
  readonly title?: string;
}

const DEFAULT_OPTIONS: readonly OptionInput[] = [
  { optionId: "allow_once" },
  { optionId: "reject_once", kind: "reject_once" },
];

function wireOption(input: OptionInput): acp.PermissionOption {
  return {
    optionId: input.optionId,
    name: input.name ?? input.optionId,
    kind: input.kind ?? "allow_once",
  };
}

function wireRequest(input: RequestInput = {}): acp.RequestPermissionRequest {
  return {
    sessionId: "sess-test",
    toolCall: {
      toolCallId: "tc-test",
      title: input.title ?? "Run the test command",
      kind: input.toolKind ?? "read",
      status: "pending",
    },
    options: (input.options ?? DEFAULT_OPTIONS).map(wireOption),
  };
}

function coreOption(optionId: string, kind = "allow_once"): PermissionOption {
  return { optionId, name: optionId, kind };
}

function coreRequest(toolKind: string, options: readonly PermissionOption[]): PermissionRequest {
  const toolCall: PermissionToolCallSummary = {
    toolCallId: toToolCallId("tc-core"),
    title: "Core request",
    name: null,
    kind: toolKind,
  };
  return {
    sessionId: toSessionId("sess-core"),
    toolCall,
    options: [...options],
  };
}

function capture(manager: PermissionManager): PermissionManagerEvent[] {
  const events: PermissionManagerEvent[] = [];
  manager.subscribe((event) => {
    events.push(event);
  });
  return events;
}

function pendingId(manager: PermissionManager, index = 0): string {
  const id = manager.list()[index]?.id;
  if (id === undefined) throw new Error(`no pending permission at index ${index}`);
  return id;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

class RecordingHost implements PermissionHandlerHost {
  readonly handlers = new Map<string, (params: unknown) => unknown | Promise<unknown>>();

  registerRequestHandler<Params, Result>(
    method: string,
    handler: (params: Params) => Result | Promise<Result>,
  ): void {
    this.handlers.set(method, handler as (params: unknown) => unknown | Promise<unknown>);
  }
}

describe("classifyOption", () => {
  const cases: ReadonlyArray<readonly [string, ReturnType<typeof classifyOption>]> = [
    ["allow_once", "allow"],
    ["ALLOW_ONCE", "allow"],
    ["allow_always", "allow_session"],
    ["allow_always_permanent", "allow_permanent"],
    ["allow_session_exact", "allow_session"],
    ["allow_session_directory_recursive", "allow_session"],
    ["allow_permanent_exact", "allow_permanent"],
    ["allow_permanent_directory_recursive", "allow_permanent"],
    ["reject_once", "reject"],
    ["reject_always", "reject"],
    ["deny_once", "reject"],
    ["choose_manually", "other"],
    ["", "other"],
  ];

  it.each(cases)("classifies %s as %s", (optionId, expected) => {
    expect(classifyOption(optionId)).toBe(expected);
  });

  it("treats session and permanent grants as dangerous options", () => {
    expect(isDangerousPermissionOption(coreOption("allow_once"))).toBe(false);
    expect(isDangerousPermissionOption(coreOption("allow_always"))).toBe(true);
    expect(isDangerousPermissionOption(coreOption("allow_permanent_exact"))).toBe(true);
    // Unrecognized vendor id, but the agent-declared kind is a session grant.
    expect(isDangerousPermissionOption(coreOption("remember_this", "allow_always"))).toBe(true);
  });
});

describe("isDangerousRequest", () => {
  it("flags shell and filesystem mutation kinds", () => {
    for (const kind of ["execute", "edit", "write", "delete", "move"]) {
      expect(isDangerousRequest(coreRequest(kind, [coreOption("allow_once")]))).toBe(true);
    }
  });

  it("does not flag read-only requests with single-use options", () => {
    expect(
      isDangerousRequest(coreRequest("read", [coreOption("allow_once"), coreOption("reject_once")])),
    ).toBe(false);
    expect(isDangerousRequest(coreRequest("other", [coreOption("reject_once")]))).toBe(false);
  });

  it("flags requests that offer any session-wide or permanent grant", () => {
    for (const optionId of [
      "allow_always",
      "allow_always_permanent",
      "allow_session_exact",
      "allow_permanent_directory_recursive",
    ]) {
      expect(isDangerousRequest(coreRequest("read", [coreOption("allow_once"), coreOption(optionId)]))).toBe(
        true,
      );
    }
  });
});

describe("pickAutoAllowOption", () => {
  it("prefers a single-use allow and never returns a persistent grant", () => {
    expect(
      pickAutoAllowOption([
        coreOption("reject_once", "reject_once"),
        coreOption("allow_always", "allow_always"),
        coreOption("allow_once"),
      ]),
    ).toBe("allow_once");
    expect(pickAutoAllowOption([coreOption("allow_always", "allow_always")])).toBeNull();
    expect(pickAutoAllowOption([coreOption("allow_permanent_exact", "allow_always")])).toBeNull();
    expect(pickAutoAllowOption([coreOption("reject_once", "reject_once")])).toBeNull();
  });
});

describe("PermissionManager option mapping", () => {
  it("answers a single-use allow option as selected", async () => {
    const manager = new PermissionManager();
    capture(manager);

    const response = manager.request(wireRequest());
    const id = pendingId(manager);
    manager.answer(id, "allow_once");

    await expect(response).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(manager.pendingCount).toBe(0);
  });

  it("maps a reject option to cancelled, which vibe treats as deny", async () => {
    const manager = new PermissionManager();
    const events = capture(manager);

    const response = manager.request(wireRequest());
    manager.answer(pendingId(manager), "reject_once");

    await expect(response).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    const resolved = events.find((event) => event.type === "resolved");
    expect(resolved).toEqual({
      type: "resolved",
      requestId: pendingIdFrom(events),
      outcome: { kind: "cancelled" },
    });
  });

  it("rejects an optionId the agent did not offer and leaves the request pending", async () => {
    const manager = new PermissionManager({ timeoutMs: 5000 });
    capture(manager);

    const response = manager.request(wireRequest());
    const id = pendingId(manager);

    expect(() => manager.answer(id, "allow_forever")).toThrow(PermissionError);
    expect(manager.pendingCount).toBe(1);

    manager.answer(id, "allow_once");
    await expect(response).resolves.toMatchObject({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
  });

  it("rejects answering an unknown or already resolved request twice", async () => {
    const manager = new PermissionManager();
    capture(manager);

    const response = manager.request(wireRequest());
    const id = pendingId(manager);
    manager.answer(id, "cancelled");
    await response;

    expect(() => manager.answer(id, "allow_once")).toThrow(PermissionError);
    expect(() => manager.answer("perm-does-not-exist", "allow_once")).toThrow(PermissionError);
  });

  it("answers an explicit cancellation without option validation", async () => {
    const manager = new PermissionManager();
    capture(manager);

    const response = manager.request(wireRequest());
    manager.answer(pendingId(manager), "cancelled");

    await expect(response).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("PermissionManager timeout and fail-closed defaults", () => {
  it("denies after the timeout and emits a timeout event", async () => {
    const manager = new PermissionManager({ timeoutMs: 20 });
    const events = capture(manager);

    const response = await manager.request(wireRequest());

    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
    expect(events.map((event) => event.type)).toEqual(["request", "timeout", "resolved"]);
    const id = pendingIdFrom(events);
    await expect(manager.waitForAnswer(id)).resolves.toEqual({ kind: "cancelled" });
    expect(manager.pendingCount).toBe(0);
  });

  it("fails closed when no interactive listener is registered", async () => {
    const manager = new PermissionManager({ timeoutMs: 60_000 });

    // No subscribe(): nobody can answer, so waiting would only deadlock the
    // agent until the timeout. The request is denied right away instead.
    const response = await manager.request(wireRequest());

    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
    expect(manager.pendingCount).toBe(0);
  });

  it("fails closed again once the only listener unsubscribes", async () => {
    const manager = new PermissionManager();
    const unsubscribe = manager.subscribe(() => undefined);
    unsubscribe();

    const response = await manager.request(wireRequest());
    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("does not let defaultMode allow bypass the missing listener", async () => {
    const manager = new PermissionManager({ policy: { defaultMode: "allow" } });

    const response = await manager.request(wireRequest());
    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("auto-selects a single-use allow for non-dangerous requests in allow mode", async () => {
    const manager = new PermissionManager({ policy: { defaultMode: "allow" } });
    const events = capture(manager);

    const response = await manager.request(wireRequest({ toolKind: "read" }));

    expect(response).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(manager.pendingCount).toBe(0);
    expect(events.map((event) => event.type)).toEqual(["request", "resolved"]);
  });

  it("answers cancelled for non-dangerous requests in reject mode", async () => {
    const manager = new PermissionManager({ policy: { defaultMode: "reject" } });
    capture(manager);

    const response = await manager.request(wireRequest());
    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("PermissionManager never auto-approves a dangerous request", () => {
  it("waits for an explicit answer for an execute request even with defaultMode allow", async () => {
    const manager = new PermissionManager({
      policy: { defaultMode: "allow" },
      timeoutMs: 5000,
    });
    const events = capture(manager);

    const response = manager.request(wireRequest({ toolKind: "execute", title: "rm -rf build" }));
    let settled = false;
    void response.then(() => {
      settled = true;
    });

    await delay(30);
    expect(settled).toBe(false);
    expect(manager.pendingCount).toBe(1);
    expect(manager.list()[0]?.dangerous).toBe(true);

    manager.answer(pendingId(manager), "allow_once");
    await expect(response).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    expect(settled).toBe(true);
    expect(events.map((event) => event.type)).toEqual(["request", "resolved"]);
  });

  it("denies a request offering only a permanent grant in allow mode", async () => {
    const manager = new PermissionManager({
      policy: { defaultMode: "allow" },
      timeoutMs: 25,
    });
    const events = capture(manager);

    const response = await manager.request(
      wireRequest({
        toolKind: "read",
        options: [{ optionId: "allow_permanent_exact", kind: "allow_always" }],
      }),
    );

    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
    expect(events.some((event) => event.type === "timeout")).toBe(true);
    expect(events.some((event) => event.type === "resolved" && event.outcome.kind === "selected")).toBe(
      false,
    );
  });

  it("denies a dangerous request immediately when no listener exists, whatever the mode", async () => {
    const manager = new PermissionManager({ policy: { defaultMode: "allow" } });

    const response = await manager.request(wireRequest({ toolKind: "execute" }));
    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("PermissionManager queue, cancel and events", () => {
  it("keeps concurrent requests independent and in FIFO order", async () => {
    const manager = new PermissionManager({ timeoutMs: 5000 });
    manager.subscribe(() => undefined);

    const first = manager.request(wireRequest({ toolKind: "read", title: "First" }));
    const second = manager.request(
      wireRequest({
        toolKind: "read",
        title: "Second",
        options: [{ optionId: "reject_once", kind: "reject_once" }],
      }),
    );

    expect(manager.list().map((permission) => permission.id)).toEqual(["perm-1", "perm-2"]);
    expect(manager.list().map((permission) => permission.toolCall.title)).toEqual([
      "First",
      "Second",
    ]);

    const secondId = pendingId(manager, 1);
    manager.answer(secondId, "reject_once");
    await expect(second).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    // The first request is untouched by answering the second.
    expect(manager.pendingCount).toBe(1);
    expect(manager.list()[0]?.id).toBe("perm-1");
    manager.answer("perm-1", "allow_once");
    await expect(first).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
  });

  it("answers every pending request with cancelled on cancelAllPending", async () => {
    const manager = new PermissionManager({ timeoutMs: 5000 });
    const events = capture(manager);

    const first = manager.request(wireRequest({ title: "First" }));
    const second = manager.request(wireRequest({ title: "Second" }));

    expect(manager.cancelAllPending("session-cancel")).toBe(2);
    await expect(first).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    await expect(second).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(manager.pendingCount).toBe(0);
    expect(events.filter((event) => event.type === "resolved")).toHaveLength(2);
    expect(() => manager.answer("perm-1", "allow_once")).toThrow(PermissionError);
    expect(manager.cancelAllPending("shutdown")).toBe(0);
  });

  it("survives a throwing listener and still delivers the request", async () => {
    const manager = new PermissionManager({ timeoutMs: 5000 });
    const seen: string[] = [];
    manager.subscribe(() => {
      throw new Error("renderer exploded");
    });
    manager.subscribe((event) => {
      if (event.type === "request") seen.push(event.request.id);
    });

    const response = manager.request(wireRequest());
    expect(seen).toEqual(["perm-1"]);
    manager.answer(pendingId(manager), "allow_once");
    await expect(response).resolves.toMatchObject({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
  });

  it("rejects waitForAnswer for an unknown request id", async () => {
    const manager = new PermissionManager();
    await expect(manager.waitForAnswer("perm-missing")).rejects.toBeInstanceOf(PermissionError);
  });
});

describe("PermissionManager sparse request enrichment", () => {
  it("fills title, name, kind and raw input from an earlier tool_call update", async () => {
    const manager = new PermissionManager({ timeoutMs: 5000 });
    const events = capture(manager);
    manager.observeUpdate("sess-test", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-sparse",
      title: "Run curl",
      kind: "execute",
      rawInput: { command: "curl https://example.test" },
      _meta: { tool_name: "bash", effect_kind: "shell" },
    });

    const response = manager.request({
      sessionId: "sess-test",
      toolCall: { toolCallId: "tc-sparse" } as acp.ToolCallUpdate,
      options: [
        wireOption({ optionId: "allow_once" }),
        wireOption({ optionId: "allow_always", kind: "allow_always" }),
        wireOption({ optionId: "reject_once", kind: "reject_once" }),
      ],
    });
    const queued = events.find((event) => event.type === "request");
    expect(queued?.type === "request" ? queued.request.toolCall : undefined).toEqual({
      toolCallId: "tc-sparse",
      title: "Run curl",
      name: "bash",
      kind: "execute",
      rawInput: { command: "curl https://example.test" },
    });
    expect(queued?.type === "request" ? queued.request.dangerous : undefined).toBe(true);

    manager.answer(pendingId(manager), "allow_once");
    await expect(response).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
  });

  it("merges incremental tool_call_update fields and reads _meta on the request", async () => {
    const manager = new PermissionManager({ timeoutMs: 5000 });
    const events = capture(manager);
    manager.observeUpdate("sess-test", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-2",
      title: "Reading",
      kind: "read",
      _meta: { tool_name: "read_file" },
    });
    manager.observeUpdate("sess-test", {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-2",
      rawInput: { file_path: "C:\\ws\\a.txt" },
    });

    const response = manager.request({
      sessionId: "sess-test",
      toolCall: { toolCallId: "tc-2" } as acp.ToolCallUpdate,
      options: [wireOption({ optionId: "allow_once" })],
    });
    const queued = events.find((event) => event.type === "request");
    expect(queued?.type === "request" ? queued.request.toolCall : undefined).toEqual({
      toolCallId: "tc-2",
      title: "Reading",
      name: "read_file",
      kind: "read",
      rawInput: { file_path: "C:\\ws\\a.txt" },
    });

    manager.answer(pendingId(manager), "allow_once");
    await response;
  });

  it("keeps cached details isolated per session", async () => {
    const manager = new PermissionManager({ timeoutMs: 5000 });
    const events = capture(manager);
    manager.observeUpdate("sess-other", {
      sessionUpdate: "tool_call",
      toolCallId: "tc-shared",
      title: "Other session call",
      kind: "execute",
      rawInput: { command: "rm -rf build" },
      _meta: { tool_name: "bash" },
    });

    const response = manager.request({
      sessionId: "sess-test",
      toolCall: { toolCallId: "tc-shared" } as acp.ToolCallUpdate,
      options: [wireOption({ optionId: "allow_once" })],
    });
    const queued = events.find((event) => event.type === "request");
    expect(queued?.type === "request" ? queued.request.toolCall : undefined).toEqual({
      toolCallId: "tc-shared",
      title: "tc-shared",
      name: null,
      kind: "other",
    });

    manager.answer(pendingId(manager), "allow_once");
    await response;
  });
});

describe("PermissionManager.registerAsHandler", () => {
  it("installs the session/request_permission reverse handler", async () => {
    const host = new RecordingHost();
    const manager = new PermissionManager();

    manager.registerAsHandler(host);

    expect([...host.handlers.keys()]).toEqual([acp.methods.client.session.requestPermission]);
    const handler = host.handlers.get(acp.methods.client.session.requestPermission);
    expect(handler).toBeDefined();

    // No listener: the handler itself must still answer (fail closed).
    const response = await handler?.(wireRequest());
    expect(response).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("returns the listener's answer through the registered handler", async () => {
    const host = new RecordingHost();
    const manager = new PermissionManager();
    manager.registerAsHandler(host);
    manager.subscribe((event) => {
      if (event.type === "request") manager.answer(event.request.id, "allow_once");
    });

    const handler = host.handlers.get(acp.methods.client.session.requestPermission);
    expect(handler).toBeDefined();
    const response = await handler?.(wireRequest({ toolKind: "execute" }));

    expect(response).toEqual({
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
  });
});

function pendingIdFrom(events: readonly PermissionManagerEvent[]): string {
  const request = events.find((event) => event.type === "request");
  if (request === undefined || request.type !== "request") {
    throw new Error("no request event captured");
  }
  return request.request.id;
}
