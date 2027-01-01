/**
 * The provider against the real fake agent (scenarios `stream` + `model`):
 * discovery lists both advertised models, and a language-model call selects
 * its model over ACP before prompting -- over the production facade and
 * process manager, with no network and no model.
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { accountReaders } from "../../src/billing.js";
import { discoverModels } from "../../src/discovery.js";
import { VibeLanguageModel } from "../../src/language-model.js";
import { buildCatalog } from "../../src/publish.js";
import { createSemaphore } from "../../src/semaphore.js";
import { HostBridge } from "../../src/bridge.js";
import { SessionRegistry } from "../../src/sessions.js";

const FAKE_AGENT = fileURLToPath(
  new URL("../../../tests/fake-agent/fake-agent.mjs", import.meta.url),
);
const AGENT_ARGS = [FAKE_AGENT, "--scenario", "stream", "--scenario", "model"] as const;

const dirs: string[] = [];

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-provider-int-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function readJsonl(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function fakeAgentProcesses(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn("pgrep", ["-f", "fake-agent.mjs"], { shell: false });
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", () => resolve(0));
    child.on("exit", (code) => {
      resolve(code === 0 ? out.split("\n").filter((line) => line.trim().length > 0).length : 0);
    });
  });
}

describe("vibe provider against the fake agent", () => {
  it("discovers all advertised models and publishes them on the provider", async () => {
    const discovery = await discoverModels({
      projectDir: project(),
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
      // The fake agent reports version 0.0.0-test by design; the floor is
      // production behaviour and covered by the unit tests.
      minVersion: null,
    });

    expect(discovery.kind).toBe("ok");
    if (discovery.kind !== "ok") return;
    expect(discovery.models.map((model) => model.id)).toEqual([
      "fake-model-a",
      "fake-model-b",
    ]);

    const catalog = buildCatalog(discovery);
    const info = catalog.info as unknown as Record<string, unknown>;
    expect(info["id"]).toBe("vibe-agent");
    expect(catalog.models).toHaveLength(2);
    expect(
      catalog.models.map((model) => (model as unknown as Record<string, unknown>)["name"]),
    ).toEqual(["fake-model-a", "fake-model-b"]);
  });

  it.each([
    { name: "one child when every switch confirms", extra: [], children: 1 },
    { name: "one child under a pinned agent (F10)", extra: ["agent-pinned"], children: 1 },
    {
      name: "one extra child for the model whose switch is not confirmed",
      extra: ["first-switch-only"],
      children: 2,
    },
  ])("reads each model's default thinking level: $name", async ({ extra, children }) => {
    const before = await fakeAgentProcesses();
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const warnings: string[] = [];
    const discovery = await discoverModels({
      projectDir: dir,
      executablePath: process.execPath,
      agentArgs: [
        FAKE_AGENT,
        ...["model", "thinking-defaults", ...extra].flatMap((name) => ["--scenario", name]),
      ],
      env: { FAKE_AGENT_EVENTS: eventsPath },
      minVersion: null,
      homeDir: dir,
      onWarning: (message) => warnings.push(message),
    });

    expect(discovery).toMatchObject({
      kind: "ok",
      models: [
        { id: "fake-model-a", thinking: ["low", "high"], confirmedThinking: "low" },
        { id: "fake-model-b", thinking: ["low", "high"], confirmedThinking: "high" },
      ],
    });
    expect(warnings).toEqual([]);
    const events = readJsonl(eventsPath);
    const count = (name: string) => events.filter((event) => event["event"] === name).length;
    expect(count("child_start")).toBe(children);
    expect(count("session_prompt")).toBe(0);
    expect(await fakeAgentProcesses()).toBeLessThanOrEqual(before);
  });

  it("serves a streamed generation on the selected model and reaps the child", async () => {
    const before = await fakeAgentProcesses();
    const model = new VibeLanguageModel("fake-model-b", {
      semaphore: createSemaphore(1),
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
    });

    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "say hello" }] }],
      headers: { "x-vibe-agent-cwd": project() },
    });
    const parts: LanguageModelV3StreamPart[] = [];
    const reader = stream.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      parts.push(next.value);
    }

    const deltas = parts
      .filter((part) => part.type === "text-delta")
      .map((part) => (part.type === "text-delta" ? part.delta : ""))
      .join("");
    expect(deltas.length).toBeGreaterThan(0);
    // Phase 1 R6: the stream scenario's thought, tool and plan updates map
    // to reasoning/tool parts exactly once each.
    const types = parts.map((part) => part.type);
    expect(types).toContain("reasoning-delta");
    const toolCalls = parts.filter(
      (part): part is Extract<LanguageModelV3StreamPart, { type: "tool-call" }> =>
        part.type === "tool-call",
    );
    expect(toolCalls.map((part) => part.toolName)).toEqual(["edit", "todowrite"]);
    expect(toolCalls.every((part) => part.providerExecuted === true)).toBe(true);
    const toolResults = parts.filter((part) => part.type === "tool-result");
    expect(toolResults).toHaveLength(2);
    const finish = parts[parts.length - 1];
    expect(finish?.type).toBe("finish");
    if (finish?.type === "finish") {
      expect(finish.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
    }
    expect(await fakeAgentProcesses()).toBeLessThanOrEqual(before);
  });

  it("enriches a sparse permission request from a tool_call update and maps it", async () => {
    const dir = project();
    const assertCalls: Array<Record<string, unknown>> = [];
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      executablePath: process.execPath,
      agentArgs: [FAKE_AGENT, "--scenario", "sparse-permission", "--scenario", "model"],
      permission: {
        permission: {
          assert: async (input) => {
            assertCalls.push(input as unknown as Record<string, unknown>);
          },
        },
      },
    });

    const result = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "read notes" }] }],
      headers: {
        "x-opencode-session-id": "ses-sparse-perm-1",
        "x-vibe-agent-cwd": dir,
      },
    });
    expect(
      result.content.some(
        (part) => part.type === "text" && part.text.includes("Permission granted."),
      ),
    ).toBe(true);
    expect(assertCalls).toHaveLength(1);
    expect(assertCalls[0]).toMatchObject({
      sessionID: "ses-sparse-perm-1",
      action: "read",
      resources: ["notes.txt"],
      save: [],
      metadata: {
        tool: "read_file",
        title: "Read notes",
        kind: "read",
      },
    });
  });

  it("reuses one Vibe session across same-session provider calls", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const logPath = join(dir, ".requests.jsonl");
    const before = await fakeAgentProcesses();
    const registry = new SessionRegistry({
      // The spare's child would re-apply FAKE_AGENT_LOG_RESET and truncate
      // this log; prestart adoption is proven in unit tests instead.
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
      env: {
        FAKE_AGENT_EVENTS: eventsPath,
        FAKE_AGENT_LOG: logPath,
        FAKE_AGENT_LOG_RESET: "1",
      },
    });
    const model = new VibeLanguageModel("fake-model-b", {
      semaphore: createSemaphore(2),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-persist-1",
      "x-vibe-agent-cwd": dir,
    };

    try {
      const first = await model.doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "first message" }] }],
        headers,
      });
      expect(first.content.some((part) => part.type === "text")).toBe(true);

      const second = await model.doGenerate({
        prompt: [
          { role: "user", content: [{ type: "text", text: "first message" }] },
          {
            role: "assistant",
            content: [{ type: "text", text: "first reply" }],
          },
          { role: "user", content: [{ type: "text", text: "second message" }] },
        ],
        headers,
      });
      expect(second.content.some((part) => part.type === "text")).toBe(true);
    } finally {
      await registry.disposeAll();
    }

    const events = readJsonl(eventsPath);
    expect(events.filter((event) => event["event"] === "session_new")).toHaveLength(1);
    const requests = readJsonl(logPath);
    const initialize = requests.find((entry) => entry["method"] === "initialize");
    const capabilities = initialize?.["clientCapabilities"] as
      | Record<string, unknown>
      | null
      | undefined;
    // Phase 0 R4: provider children do not offer client fs/terminal. The
    // SDK may still serialise fs with false flags; offered means true.
    const fs = capabilities?.["fs"] as Record<string, unknown> | undefined;
    expect(fs?.["readTextFile"]).not.toBe(true);
    expect(fs?.["writeTextFile"]).not.toBe(true);
    expect(capabilities?.["terminal"]).not.toBe(true);
    const methods = requests.map((entry) => entry["method"]);
    expect(methods.filter((method) => method === "session/prompt")).toHaveLength(2);
    expect(methods.filter((method) => method === "session/set_config_option")).toHaveLength(1);
    expect(await fakeAgentProcesses()).toBeLessThanOrEqual(before);
  });

  it("parks a bridged host call over the wire and continues it (R15 e2e)", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const before = await fakeAgentProcesses();
    const bridgeScript = fileURLToPath(new URL("../../dist/bridge.mjs", import.meta.url));
    const holder: { current?: SessionRegistry } = {};
    const bridge = new HostBridge(
      { binary: process.execPath, script: bridgeScript },
      {
        onHello: (sessionID, transport) =>
          holder.current?.sendAdvertisedTools(sessionID, transport),
        onCall: (sessionID, rpcId, tool, input) =>
          holder.current?.handleBridgeCall(sessionID, rpcId, tool, input),
        onCancel: (sessionID, rpcId) => holder.current?.handleBridgeCancel(sessionID, rpcId),
        onClose: (sessionID) => holder.current?.handleBridgeClose(sessionID),
      },
    );
    await bridge.start();
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [FAKE_AGENT, "--scenario", "bridge", "--scenario", "model"],
      env: { FAKE_AGENT_EVENTS: eventsPath },
      bridge: {
        servers: (sessionID) => bridge.servers(sessionID),
        reply: (sessionID, rpcId, result) => bridge.reply(sessionID, rpcId, result),
      },
      hostTools: ["subagent"],
    });
    holder.current = registry;
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-bridge-1",
      "x-vibe-agent-cwd": dir,
    };
    // AI SDK v3 shape: an array of function tools (live D4 finding).
    const tools = [
      {
        type: "function" as const,
        name: "subagent",
        description: "spawn a subagent",
        inputSchema: { type: "object", properties: { task: { type: "string" } } },
      },
    ];
    try {
      const first = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        headers,
        tools,
      });
      const firstParts: LanguageModelV3StreamPart[] = [];
      for await (const part of first.stream) firstParts.push(part);
      const finish = firstParts.at(-1);
      expect(finish?.type).toBe("finish");
      if (finish?.type === "finish") expect(finish.finishReason.unified).toBe("tool-calls");
      const call = firstParts.find((part) => part.type === "tool-call");
      expect(call).toMatchObject({ toolName: "subagent" });
      expect((call as { providerExecuted?: boolean }).providerExecuted).toBeUndefined();
      const parkId = (call as { toolCallId: string }).toolCallId;

      const second = await model.doStream({
        prompt: [
          { role: "user", content: [{ type: "text", text: "go" }] },
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: parkId,
                toolName: "subagent",
                input: JSON.stringify({ task: "probe" }),
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: parkId,
                toolName: "subagent",
                output: "native-ok",
              },
            ],
          } as never,
        ],
        headers,
        tools,
      });
      const secondParts: LanguageModelV3StreamPart[] = [];
      for await (const part of second.stream) secondParts.push(part);
      const text = secondParts
        .filter((part) => part.type === "text-delta")
        .map((part) => (part.type === "text-delta" ? part.delta : ""))
        .join("");
      expect(text).toContain("bridge:native-ok");
    } finally {
      await bridge.stop();
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const toolsEvent = events.find((event) => event["event"] === "bridge_tools");
    expect(toolsEvent?.["names"]).toEqual(["subagent"]);
    const resultEvent = events.find((event) => event["event"] === "bridge_result");
    expect(JSON.stringify(resultEvent?.["result"])).toContain("native-ok");
    expect(await fakeAgentProcesses()).toBeLessThanOrEqual(before);
  });

  it("forks at the journal boundary over the wire (R16 e2e)", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
      env: { FAKE_AGENT_EVENTS: eventsPath, FAKE_AGENT_STATE_DIR: join(dir, "state") },
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-fork-1",
      "x-vibe-agent-cwd": dir,
    };
    const u = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
    try {
      await model.doGenerate({ prompt: [u("one"), u("two")], headers });
      await model.doGenerate({ prompt: [u("one"), u("two"), u("three")], headers });
      registry.observeContext("ses-fork-1", [
        { id: "u1", role: "user" },
        { id: "a1", role: "assistant", providerID: "vibe-agent" },
        { id: "u2", role: "user" },
        { id: "a2", role: "assistant", providerID: "vibe-agent" },
        { id: "u3", role: "user" },
      ]);
      // N4: through(u2) retains the packed seed entry (journal-0,
      // covering one+two); the next turn delivers only "three".
      await registry.applyFork("ses-fork-1", { type: "through", messageID: "u2" });
      await model.doGenerate({ prompt: [u("one"), u("two"), u("three")], headers });
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const fork = events.find((event) => event["event"] === "session_fork");
    expect(fork?.["messageId"]).toBe("journal-0");
    // N2: the same boundary must also arrive in `_meta.messageId`.
    expect(fork?.["metaMessageId"]).toBe("journal-0");
    const prompts = events
      .filter((event) => event["event"] === "session_prompt")
      .map((event) => event["text"]);
    expect(prompts.at(-1)).toBe("three");
  });

  it("rewinds over the wire at the journal boundary (R16 e2e, F5)", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS],
      env: { FAKE_AGENT_EVENTS: eventsPath, FAKE_AGENT_STATE_DIR: join(dir, "state") },
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-rewind-1",
      "x-vibe-agent-cwd": dir,
    };
    const u = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
    try {
      await model.doGenerate({ prompt: [u("one"), u("two")], headers });
      await model.doGenerate({ prompt: [u("one"), u("two"), u("three")], headers });
      registry.observeContext("ses-rewind-1", [
        { id: "u1", role: "user" },
        { id: "a1", role: "assistant", providerID: "vibe-agent" },
        { id: "u2", role: "user" },
        { id: "a2", role: "assistant", providerID: "vibe-agent" },
        { id: "u3", role: "user" },
      ]);
      await registry.applyRevert("ses-rewind-1", "u3");
      await model.doGenerate({ prompt: [u("one"), u("two"), u("three")], headers });
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const rewind = events.find((event) => event["event"] === "session_rewind");
    // N4: _rewind/to drops the named entry; reverting to u3 removes the
    // follow-up entry carrying it (journal-1), keeping the seed entry.
    expect(rewind?.["messageId"]).toBe("journal-1");
    expect(rewind?.["restoreFiles"]).toBe(false);
    const prompts = events
      .filter((event) => event["event"] === "session_prompt")
      .map((event) => event["text"]);
    expect(prompts.at(-1)).toBe("three");
  });

  it("selects models under a pinned agent by resetting it first (F10 wire)", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [
        FAKE_AGENT,
        "--scenario",
        "stream",
        "--scenario",
        "model",
        "--scenario",
        "agent-pinned",
      ],
      env: { FAKE_AGENT_EVENTS: eventsPath },
    });
    const headers = {
      "x-opencode-session-id": "ses-f10-1",
      "x-vibe-agent-cwd": dir,
    };
    const call = (modelId: string, text: string) =>
      new VibeLanguageModel(modelId, {
        semaphore: createSemaphore(1),
        sessions: registry,
      }).doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text }] }],
        headers,
      });
    try {
      // Fresh session opens under the pinned agent (fake-model-a); asking
      // for fake-model-b must reset the agent pin, then confirm the model.
      const first = await call("fake-model-b", "one");
      expect(first.finishReason.unified).toBe("stop");
      const second = await call("fake-model-a", "two");
      expect(second.finishReason.unified).toBe("stop");
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const configSets = events.filter((event) => event["event"] === "set_config_option");
    expect(configSets[0]).toMatchObject({ configId: "agent", value: "default" });
    expect(configSets[1]).toMatchObject({ configId: "model", value: "fake-model-b" });
    const prompts = events.filter((event) => event["event"] === "session_prompt");
    expect(prompts).toHaveLength(2);
  });

  it("re-writes the model next turn after an unsolicited profile switch (N10)", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [
        ...AGENT_ARGS,
        "--scenario",
        "model",
        "--scenario",
        "profile-switch",
      ],
      env: { FAKE_AGENT_EVENTS: eventsPath, FAKE_AGENT_STATE_DIR: join(dir, "state") },
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-profile-1",
      "x-vibe-agent-cwd": dir,
    };
    const u = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] });
    try {
      // Turn 1 writes the model pin; the fake switches profile mid-turn.
      await model.doGenerate({ prompt: [u("one")], headers });
      // Turn 2 must re-write (and re-confirm) the pin, not skip it.
      await model.doGenerate({ prompt: [u("one"), u("two")], headers });
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    expect(events.some((event) => event["event"] === "profile_switched")).toBe(true);
    const modelWrites = events.filter(
      (event) => event["event"] === "set_config_option" && event["configId"] === "model",
    );
    expect(modelWrites).toHaveLength(2);
  });

  it("clamps thinking against live session levels and warns once", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const notices: string[] = [];
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [FAKE_AGENT, "--scenario", "model", "--scenario", "thinking"],
      env: { FAKE_AGENT_EVENTS: eventsPath },
      onNotice: (_level, message) => notices.push(message),
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-thinking-clamp-1",
      "x-vibe-agent-cwd": dir,
    };
    const u = (text: string) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
    });
    try {
      await model.doGenerate({
        prompt: [u("one")],
        headers,
        providerOptions: { "vibe-agent": { thinking: "max" } },
      });
      await model.doGenerate({
        prompt: [u("one"), u("two")],
        headers,
        providerOptions: { "vibe-agent": { thinking: "max" } },
      });
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const thinkingWrites = events.filter(
      (event) =>
        event["event"] === "set_config_option" &&
        event["configId"] === "thinking",
    );
    expect(thinkingWrites).toHaveLength(1);
    expect(thinkingWrites[0]).toMatchObject({ value: "high" });
    expect(
      events.filter((event) => event["event"] === "session_prompt"),
    ).toHaveLength(2);
    expect(notices.filter((message) => /"max".*"high"/.test(message))).toHaveLength(1);
  });

  it("falls back once when the agent rejects a pinned thinking write", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const notices: string[] = [];
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [
        FAKE_AGENT,
        "--scenario",
        "model",
        "--scenario",
        "thinking-reject",
      ],
      env: { FAKE_AGENT_EVENTS: eventsPath },
      onNotice: (_level, message) => notices.push(message),
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-thinking-pin-1",
      "x-vibe-agent-cwd": dir,
    };
    const u = (text: string) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
    });
    const options = { "vibe-agent": { thinking: "high" } };
    try {
      await model.doGenerate({ prompt: [u("one")], headers, providerOptions: options });
      expect(
        readJsonl(eventsPath).filter(
          (event) => event["event"] === "session_prompt",
        ),
      ).toHaveLength(1);
      await model.doGenerate({
        prompt: [u("one"), u("two")],
        headers,
        providerOptions: options,
      });
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const thinkingWrites = events.filter(
      (event) =>
        event["event"] === "set_config_option" &&
        event["configId"] === "thinking",
    );
    expect(thinkingWrites).toHaveLength(1);
    expect(
      events.filter((event) => event["event"] === "session_prompt"),
    ).toHaveLength(2);
    expect(
      notices.filter((message) => /rejected by vibe-acp/.test(message)),
    ).toHaveLength(1);
  });

  it("resets cached thinking state on model switch, fork, and revert", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [FAKE_AGENT, "--scenario", "model", "--scenario", "thinking"],
      env: {
        FAKE_AGENT_EVENTS: eventsPath,
        FAKE_AGENT_STATE_DIR: join(dir, "state"),
      },
    });
    const modelA = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const modelB = new VibeLanguageModel("fake-model-b", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const headers = {
      "x-opencode-session-id": "ses-thinking-reset-1",
      "x-vibe-agent-cwd": dir,
    };
    const u = (text: string) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
    });
    const options = { "vibe-agent": { thinking: "high" } };
    try {
      await modelA.doGenerate({ prompt: [u("one")], headers, providerOptions: options });
      await modelA.doGenerate({
        prompt: [u("one"), u("two")],
        headers,
        providerOptions: options,
      });
      await modelB.doGenerate({
        prompt: [u("one"), u("two"), u("three")],
        headers,
        providerOptions: options,
      });
      registry.observeContext("ses-thinking-reset-1", [
        { id: "u1", role: "user" },
        { id: "a1", role: "assistant", providerID: "vibe-agent" },
        { id: "u2", role: "user" },
        { id: "a2", role: "assistant", providerID: "vibe-agent" },
        { id: "u3", role: "user" },
      ]);
      await registry.applyFork("ses-thinking-reset-1", {
        type: "through",
        messageID: "u2",
      });
      await modelB.doGenerate({
        prompt: [u("one"), u("two"), u("three")],
        headers,
        providerOptions: options,
      });
      const beforeRevert = readJsonl(eventsPath).filter(
        (event) =>
          event["event"] === "set_config_option" &&
          event["configId"] === "thinking",
      ).length;
      await registry.applyRevert("ses-thinking-reset-1", "u3");
      await modelB.doGenerate({
        prompt: [u("one"), u("two"), u("three")],
        headers,
        providerOptions: options,
      });
      const afterRevert = readJsonl(eventsPath).filter(
        (event) =>
          event["event"] === "set_config_option" &&
          event["configId"] === "thinking",
      ).length;
      expect(afterRevert).toBeGreaterThan(beforeRevert);
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const thinkingWrites = events.filter(
      (event) =>
        event["event"] === "set_config_option" &&
        event["configId"] === "thinking",
    );
    // First child, model switch, fork, and revert each re-apply the pin.
    expect(thinkingWrites.length).toBeGreaterThanOrEqual(4);
    expect(events.some((event) => event["event"] === "session_fork")).toBe(true);
    expect(events.some((event) => event["event"] === "session_rewind")).toBe(true);
  });

  it("aborts during a thinking config write without dispatching a prompt", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [
        FAKE_AGENT,
        "--scenario",
        "model",
        "--scenario",
        "thinking",
        "--scenario",
        "slow-thinking",
      ],
      env: {
        FAKE_AGENT_EVENTS: eventsPath,
        FAKE_AGENT_SLOW_CONFIG_MS: "250",
      },
      onNotice: () => undefined,
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    const controller = new AbortController();
    const headers = {
      "x-opencode-session-id": "ses-thinking-abort-1",
      "x-vibe-agent-cwd": dir,
    };
    const running = model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers,
      providerOptions: { "vibe-agent": { thinking: "high" } },
      abortSignal: controller.signal,
    });
    try {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const seen = readJsonl(eventsPath).some(
          (event) =>
            event["event"] === "set_config_option" &&
            event["configId"] === "thinking",
        );
        if (seen) break;
        if (Date.now() > deadline) throw new Error("thinking config write did not start");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      controller.abort(new Error("stop during config write"));
      await expect(running).rejects.toThrow(/stop during config write|abort/i);
    } finally {
      await registry.disposeAll();
    }
    expect(
      readJsonl(eventsPath).some((event) => event["event"] === "session_prompt"),
    ).toBe(false);
  });

  it.each([
    // Refused before any work: the message goes out again with the next one.
    { scenario: "usage-limit", resent: true },
    // Refused after a tool ran: sending it again could run it twice.
    { scenario: "usage-limit-midturn", resent: false },
  ])("continues the session after a weekly refusal over the wire: $scenario (A7)", async ({
    scenario,
    resent,
  }) => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [FAKE_AGENT, "--scenario", scenario, "--scenario", "model"],
      env: { FAKE_AGENT_EVENTS: eventsPath, FAKE_AGENT_STATE_DIR: join(dir, "state") },
      ...accountReaders(),
    });
    const user = (text: string) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text }],
    });
    const input = { sessionID: "ses-limit-1", cwd: dir, modelId: "fake-model-a" };
    try {
      await expect(registry.run({ ...input, prompt: [user("first")] })).rejects.toThrow(
        "vibe-agent: Vibe refused the turn: You've used your weekly Vibe budget.",
      );
      const next = await registry.run({ ...input, prompt: [user("first"), user("second")] });
      expect(next.text).toBe("Hello from fake-vibe.");
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    const prompts = events.filter((event) => event["event"] === "session_prompt");
    expect(prompts).toHaveLength(2);
    expect(String(prompts[1]?.["text"]).includes("first")).toBe(resent);
    expect(String(prompts[1]?.["text"])).toContain("second");
    expect(events.filter((event) => event["event"] === "session_new")).toHaveLength(1);
  });

  it("does not lock the session after Vibe rejects a prompt as invalid (-32602)", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [FAKE_AGENT, "--scenario", "error", "--error-code", "-32602", "--scenario", "model"],
      env: { FAKE_AGENT_EVENTS: eventsPath, FAKE_AGENT_STATE_DIR: join(dir, "state") },
    });
    const input = { sessionID: "ses-invalid-1", cwd: dir, modelId: "fake-model-a" };
    try {
      for (const texts of [["first"], ["first", "second"]]) {
        const prompt = texts.map((text) => ({
          role: "user" as const,
          content: [{ type: "text" as const, text }],
        }));
        await expect(registry.run({ ...input, prompt })).rejects.toThrow(/session\/prompt rejected/);
      }
    } finally {
      await registry.disposeAll();
    }
    const events = readJsonl(eventsPath);
    expect(events.filter((event) => event["event"] === "session_prompt")).toHaveLength(2);
    expect(events.filter((event) => event["event"] === "child_start")).toHaveLength(1);
  });

  it("surfaces _session/retrying as one sanitized capped line (N10)", async () => {
    const dir = project();
    const eventsPath = join(dir, ".events.jsonl");
    const registry = new SessionRegistry({
      prestart: false,
      executablePath: process.execPath,
      agentArgs: [...AGENT_ARGS, "--scenario", "retrying"],
      env: { FAKE_AGENT_EVENTS: eventsPath, FAKE_AGENT_STATE_DIR: join(dir, "state") },
    });
    const model = new VibeLanguageModel("fake-model-a", {
      semaphore: createSemaphore(1),
      sessions: registry,
    });
    try {
      const { stream } = await model.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "say hello" }] }],
        headers: {
          "x-opencode-session-id": "ses-retrying-1",
          "x-vibe-agent-cwd": dir,
        },
      });
      const parts: LanguageModelV3StreamPart[] = [];
      const reader = stream.getReader();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        parts.push(next.value);
      }
      const text = parts
        .filter((part) => part.type === "text-delta")
        .map((part) => (part.type === "text-delta" ? part.delta : ""))
        .join("");
      expect(text).toContain("[Vibe is retrying (rate-limit): slow down");
      expect(text).not.toContain("\u0007");
      expect(text).not.toContain("x".repeat(201));
    } finally {
      await registry.disposeAll();
    }
    expect(readJsonl(eventsPath).some((event) => event["event"] === "retrying_sent")).toBe(true);
  });
});


