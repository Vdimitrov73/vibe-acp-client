import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { AttachmentStore, hashBytes } from "../../src/attachments.js";
import { fingerprintOf } from "../../src/prompt.js";
import { SessionRegistry, type SessionRunInput } from "../../src/sessions.js";
import {
  FileSessionStore,
  MemorySessionStore,
  type SessionRow,
  type SessionStore,
} from "../../src/store.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vibe-persist-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function input(
  sessionID: string,
  prompt: LanguageModelV3Prompt,
  over: Partial<SessionRunInput> = {},
): SessionRunInput {
  return { sessionID, cwd: "/tmp/opencode-persist", modelId: "fake-model-a", prompt, ...over };
}

function textPrompt(...texts: string[]): LanguageModelV3Prompt {
  return texts.map((text) => ({ role: "user" as const, content: [{ type: "text" as const, text }] }));
}

function savedRow(sessionID: string, extra: Partial<SessionRow> = {}): SessionRow {
  return {
    v: 1,
    sessionID,
    vibeSessionId: "sess-stub",
    cwd: "/tmp/opencode-persist",
    modelId: "fake-model-a",
    thinking: null,
    deliveredFingerprints: [],
    deliveredImages: [],
    messages: 0,
    ...extra,
  };
}

function registryOn(
  store: SessionStore,
  extra: { maxEntries?: number; onNotice?: (level: string, message: string) => void } = {},
  stub = makeStubCreateAgent({ chunks: ["ok"] }),
): SessionRegistry {
  return new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    prestart: false,
    store,
    ...extra,
  });
}

describe("peer writers, eviction and load errors (B3/B4)", () => {
  it("two registries sharing one file keep each other's newer rows", async () => {
    const storePath = join(tempDir(), "sessions.json");
    const regA = registryOn(new FileSessionStore(storePath));
    const regB = registryOn(new FileSessionStore(storePath));
    const messages = (): Record<string, number> =>
      Object.fromEntries(
        new FileSessionStore(storePath).load().map((r) => [r.sessionID, r.messages]),
      );

    await regA.run(input("ses-a", textPrompt("a1")));
    await regB.run(input("ses-b", textPrompt("b1"))); // B now holds ses-a at 1
    await regA.run(input("ses-a", textPrompt("a1", "a2")));
    await regB.run(input("ses-b", textPrompt("b1", "b2")));
    expect(messages()).toEqual({ "ses-a": 2, "ses-b": 2 });

    await regB.disposeAll();
    await regA.disposeAll();
    expect(messages()).toEqual({ "ses-a": 2, "ses-b": 2 });
  });

  it("carries the overflow eviction in the same write as the new row", async () => {
    const rows = new MemorySessionStore();
    rows.save([savedRow("ses-old", { updatedAt: 1 }), savedRow("ses-kept", { updatedAt: 2 })]);
    const writes: { rows: string[]; evicted: string[] }[] = [];
    const registry = registryOn(
      {
        load: () => rows.load(),
        save(changed, deleted, evicted = []) {
          writes.push({
            rows: changed.map((r) => r.sessionID),
            evicted: evicted.map((e) => e.sessionID),
          });
          rows.save(changed, deleted, evicted);
        },
      },
      { maxEntries: 2 },
    );

    await registry.run(input("ses-new", textPrompt("hi")));

    expect(writes[0]).toEqual({ rows: ["ses-new"], evicted: ["ses-old"] });
    expect(rows.load().map((r) => r.sessionID)).toEqual(["ses-kept", "ses-new"]);
    await registry.disposeAll();
  });

  it("fails the turn on an unreadable store, writes nothing, and retries later", async () => {
    const rows = new MemorySessionStore();
    let unreadable = true;
    let saves = 0;
    const notices: string[] = [];
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = registryOn(
      {
        load: () => {
          if (unreadable) throw Object.assign(new Error("EBUSY: locked"), { code: "EBUSY" });
          return rows.load();
        },
        save(changed, deleted, evicted) {
          saves += 1;
          rows.save(changed, deleted, evicted);
        },
      },
      { onNotice: (_level, message) => notices.push(message) },
      stub,
    );

    await expect(registry.run(input("ses-1", textPrompt("first")))).rejects.toThrow(
      /session store could not be read .*nothing was sent/,
    );
    expect(stub.calls.creates).toBe(0);
    expect(saves).toBe(0);
    expect(notices).toHaveLength(1);

    unreadable = false;
    await registry.run(input("ses-1", textPrompt("first")));
    expect(stub.calls.prompts).toHaveLength(1);
    await registry.disposeAll();
  });
});

describe("inflight proof needs non-empty text (D1)", () => {
  const interrupted = (lastText: string): MemorySessionStore => {
    const store = new MemorySessionStore();
    store.save([
      savedRow("ses-1", {
        inflight: {
          deliveredFingerprints: [fingerprintOf("fix the bug", [])],
          imageRefs: [],
          messagesBefore: 0,
          lastText,
          seed: true,
        },
      }),
    ]);
    return store;
  };

  it.each([
    ["an empty lastText", "", "anything"],
    ["both sides empty", "", ""],
    ["an empty replayed message", "fix the bug", ""],
  ])("refuses with %s", async (_name, lastText, replayed) => {
    const stub = makeStubCreateAgent({ replayUserTexts: [replayed] });
    const registry = registryOn(interrupted(lastText), {}, stub);

    await expect(registry.run(input("ses-1", textPrompt("fix the bug")))).rejects.toThrow(
      /could not be proven/,
    );
    expect(stub.calls.prompts).toEqual([]);
    await registry.disposeAll();
  });

  it("still proves a delivery whose tail matches", async () => {
    const stub = makeStubCreateAgent({ replayUserTexts: ["User: fix the bug"] });
    const registry = registryOn(interrupted("fix the bug"), {}, stub);

    await registry.run(input("ses-1", textPrompt("fix the bug", "next")));

    expect(stub.calls.prompts).toEqual(["next"]);
    await registry.disposeAll();
  });
});

describe("durable session rows (R11)", () => {
  it("resumes incrementally after a full registry restart", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const stubA = makeStubCreateAgent({ chunks: ["ok"] });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regA.run(input("ses-1", textPrompt("first")));
    await regA.disposeAll();

    const stubB = makeStubCreateAgent({ chunks: ["ok"] });
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regB.run(input("ses-1", textPrompt("first", "second")));
    expect(stubB.calls.loads).toEqual(["sess-stub"]);
    expect(stubB.calls.prompts).toEqual(["second"]);
    await regB.disposeAll();
  });

  it("proves an interrupted delivery against the load replay instead of resending", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const stubA = makeStubCreateAgent({ failRunTask: true });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await expect(regA.run(input("ses-1", textPrompt("first")))).rejects.toThrow(/agent exploded/);
    await regA.disposeAll();

    // The replay holds exactly the journaled first prompt: proven, so the
    // next turn delivers only what is genuinely new.
    const stubB = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["first"] });
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regB.run(input("ses-1", textPrompt("first", "second")));
    expect(stubB.calls.prompts).toEqual(["second"]);
    await regB.disposeAll();
  });

  it("refuses after restart when the replay cannot prove the interrupted turn", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const stubA = makeStubCreateAgent({ failRunTask: true });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await expect(regA.run(input("ses-1", textPrompt("first")))).rejects.toThrow(/agent exploded/);
    await regA.disposeAll();

    const stubB = makeStubCreateAgent({ chunks: ["ok"] }); // replay: nothing
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      store: new FileSessionStore(storePath),
    });
    await expect(regB.run(input("ses-1", textPrompt("first")))).rejects.toThrow(
      /could not be proven/,
    );
    expect(stubB.calls.prompts).toEqual([]);
    await regB.disposeAll();
  });
});

describe("fork/revert journal persistence (C3)", () => {
  const snapshot = [
    { id: "u1", role: "user" },
    { id: "a1", role: "assistant", providerID: "vibe-agent" },
    { id: "u2", role: "user" },
    { id: "a2", role: "assistant", providerID: "vibe-agent" },
    { id: "u3", role: "user" },
  ];

  async function seedTwoTurns(store: FileSessionStore): Promise<void> {
    const stub = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["one", "two", "three"] });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store,
    });
    await registry.run(input("ses-1", textPrompt("one", "two")));
    await registry.run(input("ses-1", textPrompt("one", "two", "three")));
    await registry.disposeAll();
  }

  it("persists pendingForkCut across registry reload and applies the cut without replaying the whole turn", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const store = new FileSessionStore(storePath);
    await seedTwoTurns(store);

    const stubB = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["one", "two", "three"] });
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store,
    });
    regB.observeContext("ses-1", snapshot);
    await regB.applyFork("ses-1", { type: "through", messageID: "u2" });
    expect(store.load()[0]?.pendingForkCut).toBe(2);
    await regB.disposeAll();
    expect(store.load()[0]?.pendingForkCut).toBe(2);

    const stubC = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["one", "two", "three"] });
    const regC = new SessionRegistry({
      createAgent: stubC.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regC.run(input("ses-1", textPrompt("one", "two", "three")));
    expect(stubC.calls.forks).toEqual(["replay-0"]);
    expect(stubC.calls.prompts.at(-1)).toBe("three");
    expect(stubC.calls.prompts.join("\n")).not.toContain("User: one");
    await regC.disposeAll();
  });

  it("persists pendingRevertCut across registry reload and rewinds before redelivering the tail", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const store = new FileSessionStore(storePath);
    await seedTwoTurns(store);

    const stubB = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["one", "two", "three"] });
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store,
    });
    regB.observeContext("ses-1", snapshot);
    await regB.applyRevert("ses-1", "u3");
    expect(store.load()[0]?.pendingRevertCut).toBe(2);
    await regB.disposeAll();
    expect(store.load()[0]?.pendingRevertCut).toBe(2);

    const stubC = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["one", "two", "three"] });
    const regC = new SessionRegistry({
      createAgent: stubC.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regC.run(input("ses-1", textPrompt("one", "two", "three")));
    expect(stubC.calls.rewinds).toEqual(["replay-1"]);
    expect(stubC.calls.prompts.at(-1)).toBe("three");
    expect(stubC.calls.prompts.join("\n")).not.toContain("User: one");
    await regC.disposeAll();
  });

  it("persists journal ids filled by ensureJournalIds and preserves them across reload", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const store = new FileSessionStore(storePath);
    const stubA = makeStubCreateAgent({ chunks: ["ok"], replayUserTexts: ["one", "two", "three"] });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store,
    });
    await regA.run(input("ses-1", textPrompt("one", "two")));
    await regA.run(input("ses-1", textPrompt("one", "two", "three")));
    regA.observeContext("ses-1", snapshot);

    // Live fork with no journal ids triggers ensureJournalIds (load replay).
    await regA.applyFork("ses-1", { type: "through", messageID: "u2" });
    expect(stubA.calls.loads).toEqual(["sess-stub"]);
    expect(stubA.calls.forks).toEqual(["replay-0"]);
    const saved = store.load()[0];
    expect(saved?.journal?.every((entry) => typeof entry.id === "string")).toBe(true);
    expect(saved?.journal?.[0]?.id).toBe("replay-0");
    await regA.disposeAll();
    expect(store.load()[0]?.journal?.[0]?.id).toBe("replay-0");
  });

  it("persists journal ids filled during a normal load and keeps the journal continuous", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const store = new FileSessionStore(storePath);
    const stubA = makeStubCreateAgent({ chunks: ["ok"] });
    const regA = new SessionRegistry({
      createAgent: stubA.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store,
    });
    await regA.run(input("ses-1", textPrompt("first")));
    await regA.run(input("ses-1", textPrompt("first", "second")));
    await regA.disposeAll();
    expect(store.load()[0]?.journal?.map((entry) => entry.id)).toEqual([undefined, undefined]);

    const stubB = makeStubCreateAgent({
      chunks: ["ok"],
      replayUserTexts: ["first", "second", "third"],
    });
    const regB = new SessionRegistry({
      createAgent: stubB.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store: new FileSessionStore(storePath),
    });
    await regB.run(input("ses-1", textPrompt("first", "second", "third")));
    expect(stubB.calls.loads).toEqual(["sess-stub"]);
    expect(stubB.calls.prompts).toEqual(["third"]);
    const reloaded = store.load()[0];
    expect(reloaded?.journal?.slice(0, 2).map((entry) => entry.id)).toEqual([
      "replay-0",
      "replay-1",
    ]);
    await regB.disposeAll();
  });
});

const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 10, 20]);
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 30, 40, 50]);

function imagePrompt(bytes: Buffer): LanguageModelV3Prompt {
  return [
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        {
          type: "file",
          mediaType: "image/png",
          data: bytes.toString("base64"),
        } as never,
      ],
    },
  ];
}

describe("cross-process attachment safety (F3)", () => {
  it("sweep keeps payloads referenced only by on-disk rows", async () => {
    const dir = tempDir();
    const storePath = join(dir, "sessions.json");
    const attachments = new AttachmentStore(join(dir, "att"));
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store: new FileSessionStore(storePath),
      attachments,
    });
    await registry.run(input("ses-mine", textPrompt("hello")));
    const ref = attachments.put(PNG_A, "image/png");
    // Another process writes its row (referencing the payload) AFTER this
    // registry loaded its store state - it is not in this entry map.
    new FileSessionStore(storePath).save([
      {
        v: 1,
        sessionID: "ses-other-process",
        vibeSessionId: "vibe-other",
        cwd: "/tmp/opencode-persist",
        modelId: "fake-model-a",
        thinking: null,
        deliveredFingerprints: ["fp-other"],
        deliveredImages: [[ref]],
        messages: 1,
      },
    ]);
    // Sweeping (via dispose of our own session) must consult disk rows.
    await registry.disposeSession("ses-mine");
    expect(attachments.get(ref)).toEqual(PNG_A);
    await registry.disposeAll();
  });
});

describe("image forwarding (R13)", () => {
  it("forwards accepted images as blocks and re-seeds when the image changes", async () => {
    const dir = tempDir();
    const attachments = new AttachmentStore(join(dir, "att"));
    const stub = makeStubCreateAgent({ chunks: ["ok"], image: true });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      attachments,
    });

    await registry.run(input("ses-1", imagePrompt(PNG_A)));
    const firstBlocks = stub.calls.promptBlocks[0] as Array<Record<string, unknown>>;
    expect(firstBlocks[0]).toMatchObject({ type: "text" });
    expect(firstBlocks[1]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: PNG_A.toString("base64"),
    });

    // Same text, different image: fingerprint diverges, so this re-seeds
    // on a fresh Vibe session instead of delivering nothing.
    await registry.run(input("ses-1", imagePrompt(PNG_B)));
    expect(stub.calls.creates).toBe(2);
    const secondBlocks = stub.calls.promptBlocks[1] as Array<Record<string, unknown>>;
    expect(secondBlocks[1]).toMatchObject({ data: PNG_B.toString("base64") });
    await registry.disposeAll();
  });

  it("refuses to send when a stored attachment is corrupted", async () => {
    const dir = tempDir();
    const real = new AttachmentStore(join(dir, "att"));
    // get() always fails verification (missing/corrupt payloads read null);
    // sweep is a no-op so the load-time sweep cannot heal the fixture.
    const attachments = {
      put: (bytes: Buffer, mediaType: string) => real.put(bytes, mediaType),
      get: () => null,
      sweep: () => undefined,
      totalBytes: () => 0,
      refFor: (bytes: Buffer, mediaType: string) => real.refFor(bytes, mediaType),
    } as unknown as AttachmentStore;
    void hashBytes(PNG_A);
    void writeFileSync;

    const stub = makeStubCreateAgent({ chunks: ["ok"], image: true });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
    prestart: false,
      attachments,
    });
    await expect(registry.run(input("ses-1", imagePrompt(PNG_A)))).rejects.toThrow(
      /missing or corrupted/,
    );
    expect(stub.calls.prompts).toEqual([]);
    await registry.disposeAll();
  });
});

describe("compacted sessions across a restart", () => {
  it("neither compacts nor sends the delivered messages again", async () => {
    const store = new FileSessionStore(join(tempDir(), "sessions.json"));
    const checkpoint = "<conversation-checkpoint>\n<summary>sum</summary>";
    const first = registryOn(store);
    await first.run(input("ses-cp", textPrompt("start")));
    first.observeCompaction("ses-cp", [
      { role: "user", content: [{ type: "text", text: "start" }] },
    ]);
    await first.run(input("ses-cp", textPrompt(checkpoint, "next")));
    await first.disposeAll();

    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const second = registryOn(store, {}, stub);
    await second.run(input("ses-cp", textPrompt(checkpoint, "next", "more")));
    expect(stub.calls.loads).toHaveLength(1);
    expect(stub.calls.prompts).toEqual(["more"]);
    await second.disposeAll();
  });
});

describe("damaged rows on disk (C2)", () => {
  it("blocks only the session whose delivery is uncertain", async () => {
    const path = join(tempDir(), "sessions.json");
    writeFileSync(
      path,
      JSON.stringify([
        savedRow("ses-good"),
        { ...savedRow("ses-journal"), journal: null },
        { ...savedRow("ses-marker"), inflight: {} },
      ]),
    );
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const registry = registryOn(new FileSessionStore(path), {}, stub);
    for (const id of ["ses-good", "ses-journal", "ses-new"]) {
      expect((await registry.run(input(id, textPrompt("go")))).text).toBe("ok");
    }
    await expect(registry.run(input("ses-marker", textPrompt("go")))).rejects.toThrow(
      /could not be proven/,
    );
    expect(stub.calls.prompts).toHaveLength(3);
    await registry.disposeAll();

    // The refusal is still on disk for the next start.
    const again = new FileSessionStore(path).load();
    expect(again.find((row) => row.sessionID === "ses-marker")?.stale).toBe(true);
  });
});

describe("shutdown during an active turn", () => {
  const sessionID = "ses-mid";
  const request = () => input(sessionID, textPrompt("deploy it"));
  const storedRow = async (store: SessionStore) =>
    (await store.load()).find((row) => row.sessionID === sessionID);

  /** Disposes the registry while its first prompt is running. */
  async function interruptedStore(): Promise<SessionStore> {
    const store = new FileSessionStore(join(tempDir(), "sessions.json"));
    const stub = makeStubCreateAgent({ chunks: ["ok"], holdRunTask: true });
    const registry = registryOn(store, {}, stub);
    const turn = registry.run(request());
    await vi.waitFor(() => expect(stub.calls.prompts).toHaveLength(1));
    await registry.disposeAll();
    await turn.catch(() => undefined);
    return store;
  }

  it("keeps the inflight marker on disk and refuses an unproven restart", async () => {
    const store = await interruptedStore();
    expect((await storedRow(store))?.inflight).toMatchObject({
      lastText: "deploy it",
      messagesBefore: 0,
    });

    const restarted = makeStubCreateAgent({ replayUserTexts: [] });
    const next = registryOn(store, {}, restarted);
    await expect(next.run(request())).rejects.toThrow(/could not be proven/);
    expect(restarted.calls.prompts).toEqual([]);
    await next.disposeAll();
  });

  it("does not resend a turn the replay proves was delivered", async () => {
    const store = await interruptedStore();

    const restarted = makeStubCreateAgent({ replayUserTexts: ["User: deploy it"] });
    const next = registryOn(store, {}, restarted);
    await next.run(request());
    expect(restarted.calls.prompts).toEqual([]);
    await next.disposeAll();
  });

  it("keeps the marker when the turn fails before the shutdown snapshot", async () => {
    const store = new FileSessionStore(join(tempDir(), "sessions.json"));
    const stub = makeStubCreateAgent({ holdRunTask: true });
    const registry = registryOn(store, {}, stub);
    const turn = registry.run(request());
    await vi.waitFor(() => expect(stub.calls.prompts).toHaveLength(1));

    // Hold disposeAll ahead of its snapshot while the turn fails.
    let snapshot!: () => void;
    (registry as unknown as { spareWarmPromise: Promise<void> }).spareWarmPromise =
      new Promise<void>((resolveHold) => {
        snapshot = resolveHold;
      });
    const shutdown = registry.disposeAll();
    stub.calls.rejectRunTask?.(new Error("connection lost"));
    await expect(turn).rejects.toThrow(/connection lost/);
    snapshot();
    await shutdown;

    expect((await storedRow(store))?.inflight).toBeDefined();
  });

  it("dispatches nothing once shutdown has begun", async () => {
    const store = new FileSessionStore(join(tempDir(), "sessions.json"));
    const stub = makeStubCreateAgent();
    let open!: () => void;
    const gate = new Promise<void>((resolveGate) => {
      open = resolveGate;
    });
    let reading = false;
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      prestart: false,
      store,
      readIdentity: async () => {
        reading = true;
        await gate;
        return { id: "acct" };
      },
      readAccount: async () => ({
        status: "ready",
        plan: { kind: "chat", title: "Pro" },
        budget: { usagePercentage: 10, resetAt: "2099-01-01T00:00:00.000Z", paygEnabled: false },
      }),
    });
    const turn = registry.run(request());
    await vi.waitFor(() => expect(reading).toBe(true));
    await registry.disposeAll();
    open();

    await expect(turn).rejects.toThrow(/disposed; nothing was sent/);
    expect(stub.calls.prompts).toEqual([]);
    expect((await storedRow(store))?.inflight).toBeUndefined();
  });
});
