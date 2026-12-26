import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderPlugin } from "../../src/index.js";
import { CWD_HEADER, VibeLanguageModel } from "../../src/language-model.js";
import { PROVIDER_ID } from "../../src/publish.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeContext(
  sessionDir: string,
  skillDomain?: unknown,
  eventStream?: () => AsyncIterable<unknown>,
) {
  const added: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = [];
  const disposed = vi.fn(async () => undefined);
  const hooks: Array<{ name: string; callback: (event: never) => unknown; options: unknown }> = [];
  const ctx = {
    ...(skillDomain === undefined ? {} : { skill: skillDomain }),
    options: {},
    provider: {
      reload: vi.fn(async () => undefined),
      transform: vi.fn(async (callback: (editor: unknown) => void) => {
        callback({
          add: (input: never) => added.push(input),
          list: () => [],
          get: () => undefined,
          update: () => undefined,
          remove: () => undefined,
          models: { set: () => undefined, update: () => undefined, remove: () => undefined },
        });
        return { dispose: disposed };
      }),
    },
    aisdk: {
      hook: vi.fn(async (name: string, callback: never, options: unknown) => {
        hooks.push({ name, callback, options });
        return { dispose: disposed };
      }),
    },
    session: {
      hook: vi.fn(async (name: string, callback: never, options: unknown) => {
        hooks.push({ name, callback, options });
        return { dispose: disposed };
      }),
      get: vi.fn(async () => ({ location: { directory: sessionDir } })),
    },
    permission: { assert: vi.fn(async () => undefined) },
    event: {
      subscribe: vi.fn(async function* () {
        if (eventStream === undefined) return;
        for await (const event of eventStream()) yield event;
      }),
    },
  };
  return { ctx, added, disposed, hooks };
}

function eventChannel() {
  const queued: unknown[] = [];
  const waiters: Array<() => void> = [];
  const processedWaiters: Array<() => void> = [];
  let processed = 0;
  let closed = false;
  const stream = async function* (): AsyncGenerator<unknown> {
    for (;;) {
      if (queued.length === 0) {
        if (closed) return;
        await new Promise<void>((resolve) => waiters.push(resolve));
        continue;
      }
      const event = queued.shift();
      yield event;
      processed += 1;
      for (const resolve of processedWaiters.splice(0)) resolve();
    }
  };
  return {
    stream,
    push(event: unknown) {
      queued.push(event);
      waiters.shift()?.();
    },
    async consumed(count: number) {
      while (processed < count) {
        await new Promise<void>((resolve) => processedWaiters.push(resolve));
      }
    },
    close() {
      closed = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
  };
}

describe("provider plugin setup", () => {
  it("registers the provider, sdk factory and cwd-stamping session hook", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { ctx, added, disposed, hooks } = makeContext(sessionDir);
    const plugin = createProviderPlugin({
      // Phase 2 state files stay in the test temp dir, never the real config.
      settingsPath: join(sessionDir, "vibe-agent.json"),
      catalogCachePath: join(sessionDir, "catalog.json"),
      sessionStorePath: join(sessionDir, "sessions.json"),
      attachmentDir: join(sessionDir, "attachments"),
      createAgent: stub.createAgent,
      discover: async () => ({
        kind: "ok",
        image: true,
        models: [{ id: "fake-model-a", thinking: ["low", "high"] }],
      }),
    });

    const listenersBefore = process.listenerCount("exit");
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");

    expect(ctx.provider.reload).toHaveBeenCalledTimes(1);
    expect(added).toHaveLength(1);
    expect(added[0]?.info["id"]).toBe(PROVIDER_ID);
    expect(added[0]?.info["name"]).toBe("Vibe Agent");
    const model = added[0]?.models[0] ?? {};
    expect(model["name"]).toBe("fake-model-a");
    expect((model["variants"] as unknown[]).length).toBe(2);
    expect(model["capabilities"]).toMatchObject({ tools: true, input: ["text", "image"] });
    expect(model["settings"]).toMatchObject({ thinking: "high" });

    const sdkHook = hooks.find((hook) => hook.name === "sdk");
    expect(sdkHook?.options).toEqual({ providerID: PROVIDER_ID });
    const event: { package: string; sdk?: { languageModel: (id: string) => unknown } } = {
      package: "opencode-vibe-provider",
    };
    await (sdkHook?.callback as (e: unknown) => unknown)(event);
    const languageModel = event.sdk?.languageModel("fake-model-a");
    expect(languageModel).toBeInstanceOf(VibeLanguageModel);
    expect((languageModel as VibeLanguageModel).modelId).toBe("fake-model-a");

    const sessionHook = hooks.find((hook) => hook.name === "model.request");
    expect(sessionHook?.options).toEqual({ providerID: PROVIDER_ID });
    const requestEvent = {
      sessionID: "ses-1",
      agent: "build",
      kind: "primary",
      headers: {} as Record<string, string>,
    };
    await (sessionHook?.callback as (e: unknown) => unknown)(requestEvent);
    expect(requestEvent.headers[CWD_HEADER]).toBe(sessionDir);
    expect(requestEvent.headers["x-vibe-agent-agent"]).toBe("build");
    // Phase 1 R9: the serving generation is stamped for router resolution.
    expect(typeof requestEvent.headers["x-vibe-agent-generation"]).toBe("string");

    const titleHook = hooks.find((hook) => hook.name === "title");
    expect(titleHook?.options).toEqual({ providerID: PROVIDER_ID });
    const titleEvent = {
      sessionID: "ses-title",
      messages: [
        { role: "user", content: [{ type: "text", text: "Fix the parser" }] },
      ],
      result: undefined as string | undefined,
    };
    (titleHook?.callback as (e: unknown) => void)(titleEvent);
    expect(titleEvent.result).toBe("Fix the parser");

    const compactionHook = hooks.find((hook) => hook.name === "compaction");
    expect(compactionHook?.options).toEqual({ providerID: PROVIDER_ID });
    const compactionEvent: {
      messages: Array<{ role: string; content: unknown }>;
      result?: { summary: string };
    } = {
      messages: [
        { role: "user", content: [{ type: "text", text: "Build the thing" }] },
        { role: "user", content: [{ type: "text", text: "Ship it" }] },
      ],
    };
    (compactionHook?.callback as (e: unknown) => void)(compactionEvent);
    expect(compactionEvent.result?.summary).toContain("Objective:\nBuild the thing");
    expect(compactionEvent.result?.summary).toContain("- Ship it");

    // N1: the retry veto is scoped to this provider and vetoes only
    // Vibe-turn retries; another provider's decision is untouched.
    const retryHook = hooks.find((hook) => hook.name === "retry");
    expect(retryHook?.options).toEqual({ providerID: PROVIDER_ID });
    const vibeRetryEvent = {
      sessionID: "ses-retry",
      agent: "build",
      model: { providerID: PROVIDER_ID, id: "mistral-large-4" },
      error: { name: "Error", message: "boom" },
      attempt: 2,
      decision: { retry: true, delay: 250 } as { retry: boolean; delay?: number },
    };
    (retryHook?.callback as (e: unknown) => void)(vibeRetryEvent);
    expect(vibeRetryEvent.decision).toEqual({ retry: false });

    const otherRetryEvent = {
      sessionID: "ses-retry",
      agent: "build",
      model: { providerID: "anthropic", id: "claude-sonnet" },
      error: { name: "Error", message: "boom" },
      attempt: 1,
      decision: { retry: true, delay: 250 } as { retry: boolean; delay?: number },
    };
    (retryHook?.callback as (e: unknown) => void)(otherRetryEvent);
    expect(otherRetryEvent.decision).toEqual({ retry: true, delay: 250 });

    await cleanup();
    expect(disposed).toHaveBeenCalled();
    expect(process.listenerCount("exit")).toBe(listenersBefore);
  });

  it("publishes the placeholder model when discovery finds no runtime", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    const { ctx, added } = makeContext(sessionDir);
    const plugin = createProviderPlugin({
      settingsPath: join(sessionDir, "vibe-agent-test-missing.json"),
      catalogCachePath: join(sessionDir, "vibe-agent-test-catalog.json"),
      sessionStorePath: join(sessionDir, "vibe-agent-test-sessions.json"),
      attachmentDir: join(sessionDir, "vibe-agent-test-attachments"),
      discover: async () => ({
        kind: "placeholder",
        modelId: "vibe-not-installed",
        text: "install it",
      }),
    });
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");

    expect(added[0]?.models).toHaveLength(1);
    expect(added[0]?.models[0]?.["name"]).toBe("Vibe Agent unavailable");

    await cleanup();
  });

  it("keeps serving when hostTools is on but the bridge node override is invalid (N5)", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    writeFileSync(
      join(sessionDir, "vibe-agent.json"),
      JSON.stringify({ hostTools: ["question"] }),
      "utf8",
    );
    const previous = process.env["VIBE_AGENT_BRIDGE_BINARY"];
    process.env["VIBE_AGENT_BRIDGE_BINARY"] = "/missing/node-xyz";
    try {
      const stub = makeStubCreateAgent({ chunks: ["ok"] });
      const { ctx, added } = makeContext(sessionDir);
      const plugin = createProviderPlugin({
        settingsPath: join(sessionDir, "vibe-agent.json"),
        catalogCachePath: join(sessionDir, "catalog.json"),
        sessionStorePath: join(sessionDir, "sessions.json"),
        attachmentDir: join(sessionDir, "attachments"),
        createAgent: stub.createAgent,
        discover: async () => ({
          kind: "ok",
          image: true,
          models: [{ id: "fake-model-a", thinking: ["low"] }],
        }),
      });
      const listenersBefore = process.listenerCount("exit");
      const cleanup = await plugin.setup(ctx as never);
      if (cleanup === undefined) throw new Error("setup must return a cleanup");

      // Bridge unresolved -> disabled with a notice; provider unaffected.
      expect(added).toHaveLength(1);
      expect(added[0]?.models[0]?.["name"]).toBe("fake-model-a");

      await cleanup();
      expect(process.listenerCount("exit")).toBe(listenersBefore);
    } finally {
      if (previous === undefined) delete process.env["VIBE_AGENT_BRIDGE_BINARY"];
      else process.env["VIBE_AGENT_BRIDGE_BINARY"] = previous;
    }
  });

  it("registers the bundled host-tools skill and disposes the registration on cleanup", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    const skills: Array<Record<string, unknown>> = [];
    let transformCallback: ((editor: unknown) => void) | undefined;
    const skillDispose = vi.fn(async () => undefined);
    const skillDomain = {
      transform: vi.fn(async (callback: (editor: unknown) => void) => {
        transformCallback = callback;
        callback({
          add: (skill: Record<string, unknown>) => skills.push(skill),
        });
        return { dispose: skillDispose };
      }),
    };
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { ctx } = makeContext(sessionDir, skillDomain);
    const plugin = createProviderPlugin({
      settingsPath: join(sessionDir, "vibe-agent.json"),
      catalogCachePath: join(sessionDir, "catalog.json"),
      sessionStorePath: join(sessionDir, "sessions.json"),
      attachmentDir: join(sessionDir, "attachments"),
      createAgent: stub.createAgent,
      discover: async () => ({
        kind: "ok",
        image: true,
        models: [{ id: "fake-model-a", thinking: ["low"] }],
      }),
    });
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");

    expect(skillDomain.transform).toHaveBeenCalledTimes(1);
    expect(transformCallback).toBeTypeOf("function");
    expect(skills).toHaveLength(1);
    const skill = skills[0] ?? {};
    expect(skill["id"]).toBe("vibe-agent-host-tools");
    expect(skill["name"]).toBe("vibe-agent-host-tools");
    expect(String(skill["path"])).toMatch(/skills[\\/]vibe-agent-host-tools[\\/]SKILL\.md$/);
    const content = String(skill["content"]);
    expect(content).toContain("mcp_opencode_host");
    expect(content).toContain("todowrite");
    expect(content).toContain("subagent");
    expect(content).toContain("provider/model#variant");
    expect(content).toContain("background");

    expect(skillDispose).not.toHaveBeenCalled();
    await cleanup();
    expect(skillDispose).toHaveBeenCalledTimes(1);
  });

  it("no-ops and logs skill.disabled once when the host skill registry API is absent", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { ctx } = makeContext(sessionDir);
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as never);
    try {
      const plugin = createProviderPlugin({
        settingsPath: join(sessionDir, "vibe-agent.json"),
        catalogCachePath: join(sessionDir, "catalog.json"),
        sessionStorePath: join(sessionDir, "sessions.json"),
        attachmentDir: join(sessionDir, "attachments"),
        createAgent: stub.createAgent,
        discover: async () => ({
          kind: "ok",
          image: true,
          models: [{ id: "fake-model-a", thinking: ["low"] }],
        }),
      });
      const cleanup = await plugin.setup(ctx as never);
      if (cleanup === undefined) throw new Error("setup must return a cleanup");
      await cleanup();
    } finally {
      spy.mockRestore();
    }
    const skillWarnings = writes.filter((line) => line.includes("skill.disabled"));
    expect(skillWarnings).toHaveLength(1);
  });

  it("warms one prestart spare only when runtime resolution succeeds", async () => {
    const okDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(okDir);
    const okStub = makeStubCreateAgent({ chunks: ["ok"] });
    const { ctx } = makeContext(okDir);
    const okPlugin = createProviderPlugin({
      projectDir: okDir,
      settingsPath: join(okDir, "vibe-agent.json"),
      catalogCachePath: join(okDir, "catalog.json"),
      sessionStorePath: join(okDir, "sessions.json"),
      attachmentDir: join(okDir, "attachments"),
      createAgent: okStub.createAgent,
      discover: async () => ({
        kind: "ok",
        image: true,
        models: [{ id: "fake-model-a", thinking: ["low"] }],
      }),
    });
    const okCleanup = await okPlugin.setup(ctx as never);
    if (okCleanup === undefined) throw new Error("setup must return a cleanup");
    await waitFor(() => expect(okStub.calls.creates).toBe(1));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(okStub.calls.creates).toBe(1);
    expect(okStub.calls.options[0]?.projectDir).toBe(okDir);
    expect(okStub.calls.prompts).toEqual([]);
    await okCleanup();
    expect(okStub.calls.disposed).toBe(1);

    const badDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(badDir);
    const degradedStub = makeStubCreateAgent({ chunks: ["ok"] });
    const degradedCtx = makeContext(badDir);
    const degradedPlugin = createProviderPlugin({
      projectDir: badDir,
      settingsPath: join(badDir, "vibe-agent.json"),
      catalogCachePath: join(badDir, "catalog.json"),
      sessionStorePath: join(badDir, "sessions.json"),
      attachmentDir: join(badDir, "attachments"),
      createAgent: degradedStub.createAgent,
      discover: async () => ({
        kind: "placeholder",
        modelId: "vibe-not-installed",
        text: "install it",
      }),
    });
    const degradedCleanup = await degradedPlugin.setup(degradedCtx.ctx as never);
    if (degradedCleanup === undefined) throw new Error("setup must return a cleanup");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(degradedStub.calls.creates).toBe(0);
    await degradedCleanup();
  });

  it("disables Vibe internal subagents in every child when the host subagent is advertised", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    writeFileSync(
      join(sessionDir, "vibe-agent.json"),
      JSON.stringify({ hostTools: ["subagent"] }),
      "utf8",
    );
    const previous = process.env["VIBE_AGENT_BRIDGE_BINARY"];
    // A missing bridge binary disables only the bridge; the policy env must
    // still reach the child so invisible Vibe subagents are not a fallback.
    process.env["VIBE_AGENT_BRIDGE_BINARY"] = "/missing/node-xyz";
    const warnings: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      warnings.push(String(chunk));
      return true;
    }) as never);
    try {
      const stub = makeStubCreateAgent({ chunks: ["ok"] });
      const { ctx, hooks } = makeContext(sessionDir);
      let discoveryEnv: Readonly<Record<string, string | undefined>> | undefined;
      const plugin = createProviderPlugin({
        settingsPath: join(sessionDir, "vibe-agent.json"),
        catalogCachePath: join(sessionDir, "catalog.json"),
        sessionStorePath: join(sessionDir, "sessions.json"),
        attachmentDir: join(sessionDir, "attachments"),
        createAgent: stub.createAgent,
        discover: async (deps) => {
          discoveryEnv = deps.env;
          return {
            kind: "ok",
            image: true,
            models: [{ id: "fake-model-a", thinking: ["low"] }],
          };
        },
      });
      const cleanup = await plugin.setup(ctx as never);
      if (cleanup === undefined) throw new Error("setup must return a cleanup");
      try {
        await waitFor(() => expect(stub.calls.creates).toBe(1));
        expect(discoveryEnv).toEqual({ VIBE_ENABLE_SUBAGENTS: "false" });
        expect(stub.calls.options[0]?.env).toEqual({ VIBE_ENABLE_SUBAGENTS: "false" });
        const combined = warnings.filter(
          (line) => line.includes("host-tools bridge is disabled") && line.includes("Vibe internal subagents remain disabled"),
        );
        expect(combined).toHaveLength(1);

        // Ephemeral model calls take the same child environment.
        const sdkHook = hooks.find((hook) => hook.name === "sdk");
        const sdkEvent: {
          package: string;
          sdk?: { languageModel: (id: string) => unknown };
        } = { package: "opencode-vibe-provider" };
        await (sdkHook?.callback as (event: unknown) => unknown)(sdkEvent);
        const model = sdkEvent.sdk?.languageModel("fake-model-a") as VibeLanguageModel;
        const result = await model.doGenerate({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        });
        expect(result.content).toEqual([{ type: "text", text: "ok" }]);
        expect(stub.calls.creates).toBe(2);
        expect(stub.calls.options[1]?.env).toEqual({ VIBE_ENABLE_SUBAGENTS: "false" });
      } finally {
        await cleanup();
      }
    } finally {
      stderrSpy.mockRestore();
      if (previous === undefined) delete process.env["VIBE_AGENT_BRIDGE_BINARY"];
      else process.env["VIBE_AGENT_BRIDGE_BINARY"] = previous;
    }
  });

  it("leaves Vibe subagents enabled when the host subagent is not advertised", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { ctx } = makeContext(sessionDir);
    let discoveryEnv: Readonly<Record<string, string | undefined>> | undefined;
    const plugin = createProviderPlugin({
      settingsPath: join(sessionDir, "vibe-agent.json"),
      catalogCachePath: join(sessionDir, "catalog.json"),
      sessionStorePath: join(sessionDir, "sessions.json"),
      attachmentDir: join(sessionDir, "attachments"),
      createAgent: stub.createAgent,
      discover: async (deps) => {
        discoveryEnv = deps.env;
        return {
          kind: "ok",
          image: true,
          models: [{ id: "fake-model-a", thinking: ["low"] }],
        };
      },
    });
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    try {
      await waitFor(() => expect(stub.calls.creates).toBe(1));
      expect(discoveryEnv).toBeUndefined();
      expect(stub.calls.options[0]?.env).toBeUndefined();
    } finally {
      await cleanup();
    }
  });

  it("clamps a configured thinking default with the same policy as live turns", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    writeFileSync(
      join(sessionDir, "vibe-agent.json"),
      JSON.stringify({ thinking: "medium" }),
      "utf8",
    );
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { ctx, added } = makeContext(sessionDir);
    const plugin = createProviderPlugin({
      settingsPath: join(sessionDir, "vibe-agent.json"),
      catalogCachePath: join(sessionDir, "catalog.json"),
      sessionStorePath: join(sessionDir, "sessions.json"),
      attachmentDir: join(sessionDir, "attachments"),
      createAgent: stub.createAgent,
      discover: async () => ({
        kind: "ok",
        image: true,
        models: [{ id: "fake-model-a", thinking: ["low", "high"] }],
      }),
    });
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    try {
      const model = added[0]?.models[0] ?? {};
      expect(model["settings"]).toMatchObject({ thinking: "high" });
    } finally {
      await cleanup();
    }
  });

  it("re-seeds after session.revert.cleared instead of keeping the staged cut", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "provider-plugin-"));
    dirs.push(sessionDir);
    const channel = eventChannel();
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["one", "two", "three"],
    });
    const { ctx, hooks } = makeContext(sessionDir, undefined, () => channel.stream());
    const options = ctx.options as Record<string, unknown>;
    options["prestart"] = false;
    const plugin = createProviderPlugin({
      settingsPath: join(sessionDir, "vibe-agent.json"),
      catalogCachePath: join(sessionDir, "catalog.json"),
      sessionStorePath: join(sessionDir, "sessions.json"),
      attachmentDir: join(sessionDir, "attachments"),
      createAgent: stub.createAgent,
      discover: async () => ({
        kind: "ok",
        image: true,
        models: [{ id: "fake-model-a", thinking: ["low"] }],
      }),
    });
    const cleanup = await plugin.setup(ctx as never);
    if (cleanup === undefined) throw new Error("setup must return a cleanup");
    try {
      const sdkHook = hooks.find((hook) => hook.name === "sdk");
      const sdkEvent: {
        package: string;
        sdk?: { languageModel: (id: string) => unknown };
      } = { package: "opencode-vibe-provider" };
      await (sdkHook?.callback as (event: unknown) => unknown)(sdkEvent);
      const model = sdkEvent.sdk?.languageModel("fake-model-a");
      if (!(model instanceof VibeLanguageModel)) throw new Error("model missing");
      const u = (text: string) => ({
        role: "user" as const,
        content: [{ type: "text" as const, text }],
      });
      const headers = {
        "x-opencode-session-id": "ses-revert",
        "x-vibe-agent-cwd": sessionDir,
      };
      await model.doGenerate({ prompt: [u("one"), u("two")], headers });
      await model.doGenerate({
        prompt: [u("one"), u("two"), u("three")],
        headers,
      });
      const contextHook = hooks.find((hook) => hook.name === "context");
      (contextHook?.callback as (event: unknown) => unknown)({
        sessionID: "ses-revert",
        messages: [
          { id: "u1", role: "user" },
          { id: "a1", role: "assistant", providerID: "vibe-agent" },
          { id: "u2", role: "user" },
          { id: "a2", role: "assistant", providerID: "vibe-agent" },
          { id: "u3", role: "user" },
        ],
        options: {},
      });
      channel.push({
        type: "session.revert.staged",
        properties: { sessionID: "ses-revert", revert: { messageID: "u3" } },
      });
      await waitFor(() => expect(stub.calls.rewinds).toEqual(["replay-1"]));
      channel.push({
        type: "session.revert.cleared",
        properties: { sessionID: "ses-revert" },
      });
      await channel.consumed(2);
      await model.doGenerate({
        prompt: [u("one"), u("two"), u("three")],
        headers,
      });
      const lastPrompt = stub.calls.prompts.at(-1) ?? "";
      expect(lastPrompt).toContain("User: one");
      expect(lastPrompt).toContain("User: two");
      expect(lastPrompt).toContain("User: three");
    } finally {
      channel.close();
      await cleanup();
    }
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
