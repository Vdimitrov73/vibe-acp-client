import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CATALOG_CACHE_VERSION, shouldRefreshCatalog } from "../../src/catalog-cache.js";
import {
  discoverModels,
  NOT_INSTALLED_MODEL,
  OUTDATED_MODEL,
} from "../../src/discovery.js";
import { buildMetadataIndex } from "../../src/limits.js";
import { buildCatalog } from "../../src/publish.js";
import { makeStubCreateAgent } from "../helpers/stub-agent.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

function cachedRowJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: CATALOG_CACHE_VERSION,
    fetchedAt: 1,
    key: "old-key",
    version: "3.2.2",
    image: false,
    models: [{ id: "cached-model", thinking: ["high"] }],
    ...overrides,
  });
}

/** Levels advertised but no default displayed: every model needs a fresh child. */
const noDisplayedDefault = {
  models: ["fake-model-a", "fake-model-b"],
  thinkingLevelsByModel: { "fake-model-a": ["low"], "fake-model-b": ["max"] },
};

describe("discoverModels", () => {
  it("lists every advertised model with its thinking levels and image flag", async () => {
    const stub = makeStubCreateAgent({
      image: true,
      models: ["fake-model-a", "fake-model-b"],
      thinkingByModel: { "fake-model-a": ["low", "high"], "fake-model-b": ["max"] },
      defaultThinkingByModel: { "fake-model-a": "high", "fake-model-b": "max" },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery).toEqual({
      kind: "ok",
      image: true,
      version: "3.2.2",
      models: [
        { id: "fake-model-a", thinking: ["low", "high"], aliases: ["fake-model-a"], confirmedThinking: "high" },
        { id: "fake-model-b", thinking: ["max"], aliases: ["fake-model-b"], confirmedThinking: "max" },
      ],
    });
    // One switch per model on one child yields levels and default (F11).
    expect(stub.calls.setModel).toEqual(["fake-model-a", "fake-model-b"]);
    expect(stub.calls.prompts).toEqual([]);
    expect(stub.calls.creates).toBe(1);
    expect(stub.calls.disposed).toBe(1);
  });

  it("forwards environment overrides to every discovery child", async () => {
    const stub = makeStubCreateAgent(noDisplayedDefault);
    const env = { VIBE_ENABLE_SUBAGENTS: "false" };
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
      env,
    });

    expect(discovery.kind).toBe("ok");
    expect(stub.calls.creates).toBe(3);
    expect(stub.calls.options.map((options) => options.env)).toEqual([env, env, env]);
  });

  it("returns the outdated placeholder below the runtime floor without prompting", async () => {
    const stub = makeStubCreateAgent({ version: "3.1.2" });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery.kind).toBe("placeholder");
    if (discovery.kind === "placeholder") {
      expect(discovery.modelId).toBe(OUTDATED_MODEL);
      expect(discovery.text).toContain("uv tool upgrade mistral-vibe");
    }
    expect(stub.calls.prompts).toEqual([]);
    expect(stub.calls.disposed).toBe(1);
  });

  it("returns the not-installed placeholder when creation fails", async () => {
    const discovery = await discoverModels({
      createAgent: async () => {
        throw new Error("spawn vibe-acp ENOENT");
      },
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery.kind).toBe("placeholder");
    if (discovery.kind === "placeholder") {
      expect(discovery.modelId).toBe(NOT_INSTALLED_MODEL);
      expect(discovery.text).toContain("uv tool install mistral-vibe");
    }
  });

  it("collapses alias/name pairs to one model carrying catalogue context and vision", async () => {
    const stub = makeStubCreateAgent({
      image: true,
      models: [
        "mistral-large-4",
        "mistral-large-4-0",
        "deepseek-4.1",
        "deepseek-v4-1-flash-1017",
        "glm-5.4",
      ],
      thinkingByModel: {
        "mistral-large-4": ["low", "high"],
        "deepseek-4.1": ["off", "high", "max"],
        "glm-5.4": ["low", "high", "max"],
      },
      defaultThinkingByModel: {
        "mistral-large-4": "high",
        "deepseek-4.1": "max",
        "glm-5.4": "max",
      },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
      metadata: buildMetadataIndex(
        [
          { id: "mistral-large-4-0", aliases: ["mistral-large-4"], context: 1048576, vision: true },
        ],
        [
          { name: "mistral-large-4-0", alias: "mistral-large-4", context: 1048576, vision: true },
          { name: "deepseek-v4-1-flash-1017", alias: "deepseek-4.1", context: 1048576, vision: true },
          { name: "zai-glm-5-4", alias: "glm-5.4", context: 1048576 },
        ],
      ),
    });

    expect(discovery).toEqual({
      kind: "ok",
      image: true,
      version: "3.2.2",
      models: [
        {
          id: "mistral-large-4",
          thinking: ["low", "high"],
          context: 1048576,
          vision: true,
          aliases: ["mistral-large-4", "mistral-large-4-0"],
          confirmedThinking: "high",
        },
        {
          id: "deepseek-4.1",
          thinking: ["off", "high", "max"],
          context: 1048576,
          vision: true,
          aliases: ["deepseek-4.1", "deepseek-v4-1-flash-1017"],
          confirmedThinking: "max",
        },
        {
          id: "glm-5.4",
          thinking: ["low", "high", "max"],
          context: 1048576,
          aliases: ["glm-5.4"],
          confirmedThinking: "max",
        },
      ],
    });

    const catalog = buildCatalog(discovery);
    const first = catalog.models[0] as unknown as Record<string, unknown>;
    expect(first["limit"]).toMatchObject({ context: 1048576 });
    expect(first["capabilities"]).toMatchObject({ input: ["text", "image"] });
  });

  it("publishes catalogue vision=false as text-only even when the runtime takes images", () => {
    const catalog = buildCatalog({
      kind: "ok",
      image: true,
      models: [{ id: "zai-glm-5-3", thinking: ["high"], context: 1048576, vision: false }],
    });
    const model = catalog.models[0] as unknown as Record<string, unknown>;
    expect(model["limit"]).toMatchObject({ context: 1048576 });
    expect(model["capabilities"]).toMatchObject({ input: ["text"] });
  });

  it("reads thinking levels from _meta (R8) and defaults from one child", async () => {
    const stub = makeStubCreateAgent({
      models: ["fake-model-a", "fake-model-b"],
      thinkingLevelsByModel: { "fake-model-a": ["low", "high"], "fake-model-b": ["low", "max"] },
      thinkingByModel: { "fake-model-a": ["low", "high"], "fake-model-b": ["low", "max"] },
      defaultThinkingByModel: { "fake-model-a": "high", "fake-model-b": "low" },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });
    expect(discovery.kind).toBe("ok");
    if (discovery.kind === "ok") {
      expect(discovery.models.map((m) => [m.thinking, m.confirmedThinking])).toEqual([
        [["low", "high"], "high"],
        [["low", "max"], "low"],
      ]);
    }
    expect(stub.calls.setModel).toEqual(["fake-model-a", "fake-model-b"]);
    expect(stub.calls.creates).toBe(1);
  });

  it("starts a fresh child only for the model the discovery session cannot confirm", async () => {
    const levels = {
      "fake-model-a": ["low", "high"],
      "fake-model-b": ["low", "high"],
      "fake-model-c": ["low", "high"],
    };
    const stub = makeStubCreateAgent({
      models: Object.keys(levels),
      thinkingLevelsByModel: levels,
      thinkingByModel: levels,
      defaultThinkingByModel: {
        "fake-model-a": "high",
        "fake-model-b": "low",
        "fake-model-c": "high",
      },
      // The first switch to b fails; the fresh child's switch succeeds.
      rejectSetModelFor: new Set(["fake-model-b"]),
      rejectSetModelTimes: 1,
    });
    const warnings: string[] = [];
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
      onWarning: (message) => warnings.push(message),
    });
    expect(discovery).toMatchObject({
      kind: "ok",
      models: [
        { id: "fake-model-a", confirmedThinking: "high" },
        { id: "fake-model-b", confirmedThinking: "low" },
        { id: "fake-model-c", confirmedThinking: "high" },
      ],
    });
    expect(stub.calls.creates).toBe(2);
    expect(stub.calls.disposed).toBe(2);
    expect(warnings).toEqual([]);
  });

  it("publishes levels without a default when the fresh child cannot confirm either", async () => {
    const stub = makeStubCreateAgent({
      models: ["fake-model-a"],
      thinkingLevelsByModel: { "fake-model-a": ["low", "high"] },
      failSetModelFor: new Set(["fake-model-a"]),
    });
    const warnings: string[] = [];
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
      onWarning: (message) => warnings.push(message),
    });
    expect(discovery.kind).toBe("ok");
    if (discovery.kind !== "ok") return;
    expect(discovery.models).toEqual([
      { id: "fake-model-a", thinking: ["low", "high"], aliases: ["fake-model-a"] },
    ]);
    expect(stub.calls.creates).toBe(2);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("thinking default probe for fake-model-a failed");
  });

  it("never takes the default from an alias when the published id is refused", async () => {
    const stub = makeStubCreateAgent({
      models: ["deepseek-4.1", "deepseek-v4-1-flash-1017"],
      thinkingByModel: { "deepseek-v4-1-flash-1017": ["off", "high"] },
      defaultThinkingByModel: { "deepseek-v4-1-flash-1017": "high" },
      failSetModelFor: new Set(["deepseek-4.1"]),
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
      metadata: buildMetadataIndex(
        [],
        [{ name: "deepseek-v4-1-flash-1017", alias: "deepseek-4.1", context: 1048576 }],
      ),
    });
    expect(discovery.kind).toBe("ok");
    if (discovery.kind !== "ok") return;
    expect(discovery.models).toHaveLength(1);
    expect(discovery.models[0]).toMatchObject({ id: "deepseek-4.1", thinking: ["off", "high"] });
    expect(discovery.models[0]?.confirmedThinking).toBeUndefined();
  });

  it("publishes every advertised level and probes only the default (F11)", async () => {
    const stub = makeStubCreateAgent({
      models: ["fake-model-a"],
      thinkingByModel: { "fake-model-a": ["low", "high", "max"] },
      defaultThinkingByModel: { "fake-model-a": "high" },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });
    expect(discovery.kind).toBe("ok");
    if (discovery.kind !== "ok") return;
    expect(discovery.models[0]).toMatchObject({
      thinking: ["low", "high", "max"],
      confirmedThinking: "high",
    });
    const catalog = buildCatalog(discovery);
    const model = catalog.models[0] as unknown as Record<string, unknown>;
    expect(model["settings"]).toMatchObject({ thinking: "high" });
    expect((model["variants"] as Array<Record<string, unknown>>).map((v) => v["id"])).toEqual([
      "low",
      "high",
      "max",
    ]);
  });

  it("uses the probed default when it is the strongest level", async () => {
    const stub = makeStubCreateAgent({
      models: ["fake-model-a"],
      thinkingLevelsByModel: { "fake-model-a": ["low", "max"] },
      thinkingByModel: { "fake-model-a": ["low", "max"] },
      defaultThinkingByModel: { "fake-model-a": "max" },
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });
    expect(discovery.kind).toBe("ok");
    if (discovery.kind !== "ok") return;
    expect(discovery.models[0]).toMatchObject({
      thinking: ["low", "max"],
      confirmedThinking: "max",
    });
  });

  it("serves fresh and stale catalogue caches immediately and refreshes stale rows in background", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-catcache-"));
    const cachePath = join(dir, "catalog.json");
    let now = 1_000_000;
    const readKey = (): string => (JSON.parse(readFileSync(cachePath, "utf8")) as { key: string }).key;
    try {
      const stub = makeStubCreateAgent({
        models: ["fake-model-a"],
        thinkingByModel: { "fake-model-a": ["high"] },
      });
      const run = (cacheKey = "path-default") =>
        discoverModels({
          createAgent: stub.createAgent,
          projectDir: "/tmp/opencode-discovery",
          cachePath,
          cacheKey,
          now: () => now,
        });

      const first = await run();
      expect(first.kind).toBe("ok");
      expect(stub.calls.creates).toBe(1);

      // Fresh cache hit: no probe spawned.
      now += 60_000;
      const second = await run();
      expect(second).toEqual(first);
      expect(stub.calls.creates).toBe(1);

      // Past the 6 h TTL: cached catalogue returned immediately, refreshed in background.
      now += 7 * 60 * 60_000;
      const stale = await run();
      expect(stale).toEqual(first);
      await waitFor(() => {
        const row = JSON.parse(readFileSync(cachePath, "utf8")) as { fetchedAt: number };
        return row.fetchedAt === now;
      });
      expect(stub.calls.creates).toBe(2);

      // Fresh at the refreshed timestamp: no new spawn.
      const afterRefresh = await run();
      expect(afterRefresh).toEqual(first);
      expect(stub.calls.creates).toBe(2);

      // Fingerprint (cache key) mismatch: stale row returned immediately, refreshed in background.
      now += 10_000;
      const previousKey = readKey();
      const mismatch = await run("/other/vibe-acp");
      expect(mismatch).toEqual(first);
      await waitFor(() => readKey() !== previousKey && readKey().includes("/other/vibe-acp"));
      expect(stub.calls.creates).toBe(3);
      expect(await run("/other/vibe-acp")).toEqual(first);
      expect(stub.calls.creates).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves stale cache while a failing background refresh keeps the cached catalogue", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-catfail-"));
    const cachePath = join(dir, "catalog.json");
    try {
      const row = cachedRowJson();
      writeFileSync(cachePath, row, "utf8");
      const warnings: string[] = [];
      const discovery = await discoverModels({
        createAgent: async () => {
          throw new Error("spawn failed");
        },
        projectDir: "/tmp/opencode-discovery",
        cachePath,
        cacheKey: "path-default",
        now: () => 10_000_000,
        onWarning: (message) => warnings.push(message),
      });
      expect(discovery).toEqual({
        kind: "ok",
        image: false,
        version: "3.2.2",
        models: [{ id: "cached-model", thinking: ["high"] }],
      });
      await waitFor(() => warnings.some((message) => message.includes("spawn failed")));
      expect(readFileSync(cachePath, "utf8")).toBe(row);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent stale reads into one background probe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-catdedup-"));
    const cachePath = join(dir, "catalog.json");
    try {
      writeFileSync(cachePath, cachedRowJson(), "utf8");
      const stub = makeStubCreateAgent({
        models: ["fake-model-a"],
        thinkingByModel: { "fake-model-a": [] },
      });
      let calls = 0;
      let releaseGate: (() => void) | undefined;
      const gate = new Promise<void>((resolveGate) => {
        releaseGate = resolveGate;
      });
      const createAgent = async (options: Parameters<typeof stub.createAgent>[0]) => {
        calls += 1;
        await gate;
        return stub.createAgent(options);
      };
      const run = () =>
        discoverModels({
          createAgent,
          projectDir: "/tmp/opencode-discovery",
          cachePath,
          cacheKey: "path-default",
          now: () => 10_000_000,
        });
      const [first, second] = await Promise.all([run(), run()]);
      expect(first.kind).toBe("ok");
      expect(second).toEqual(first);
      await waitFor(() => calls === 1);
      releaseGate?.();
      await waitFor(() => {
        const row = JSON.parse(readFileSync(cachePath, "utf8")) as { fetchedAt: number };
        return row.fetchedAt === 10_000_000;
      });
      await sleep(20);
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a background probe when the cache was updated within the last few seconds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-catrecent-"));
    const cachePath = join(dir, "catalog.json");
    try {
      const now = 10_000_000;
      const row = cachedRowJson({ fetchedAt: now - 1_000 });
      writeFileSync(cachePath, row, "utf8");
      let calls = 0;
      const discovery = await discoverModels({
        createAgent: async () => {
          calls += 1;
          throw new Error("must not probe");
        },
        projectDir: "/tmp/opencode-discovery",
        cachePath,
        cacheKey: "path-default",
        now: () => now,
      });
      expect(discovery.kind).toBe("ok");
      await sleep(30);
      expect(calls).toBe(0);
      expect(readFileSync(cachePath, "utf8")).toBe(row);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refreshes fingerprint mismatches in background and rebuilds synchronously on explicit refresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-catfingerprint-"));
    const cachePath = join(dir, "catalog.json");
    const binaryPath = join(dir, "vibe-acp");
    const configPath = join(dir, "config.toml");
    const baseNow = 1_700_000_000_000;
    let clock = baseNow;
    const readKey = (): string => (JSON.parse(readFileSync(cachePath, "utf8")) as { key: string }).key;
    try {
      writeFileSync(binaryPath, "binary-v1", "utf8");
      writeFileSync(configPath, "[[models]]\nname = \"fake-model-a\"\n", "utf8");
      utimesSync(binaryPath, new Date(baseNow - 10_000), new Date(baseNow - 10_000));
      utimesSync(configPath, new Date(baseNow - 8_000), new Date(baseNow - 8_000));
      const stub = makeStubCreateAgent({
        models: ["fake-model-a"],
        thinkingByModel: { "fake-model-a": ["high"] },
      });
      const run = (overrides: { refreshCatalog?: boolean } = {}) =>
        discoverModels({
          createAgent: stub.createAgent,
          projectDir: "/tmp/opencode-discovery",
          executablePath: binaryPath,
          resolvedExecutablePath: binaryPath,
          homeDir: dir,
          cachePath,
          cacheKey: "path-default",
          now: () => clock,
          ...overrides,
        });

      const first = await run();
      expect(first.kind).toBe("ok");
      expect(stub.calls.creates).toBe(1);

      // Unchanged binary and config.toml: fresh cache hit, no spawn.
      const hit = await run();
      expect(hit).toEqual(first);
      expect(stub.calls.creates).toBe(1);

      // config.toml mtime change invalidates the key via background refresh.
      writeFileSync(configPath, "[[models]]\nname = \"fake-model-a\"\n# edited\n", "utf8");
      utimesSync(configPath, new Date(baseNow - 2_000), new Date(baseNow - 2_000));
      clock = baseNow + 10_000;
      const afterConfigEdit = readKey();
      expect(await run()).toEqual(first);
      await waitFor(() => readKey() !== afterConfigEdit);
      expect(stub.calls.creates).toBe(2);
      expect(await run()).toEqual(first);
      expect(stub.calls.creates).toBe(2);

      // Binary mtime change (upgrade) invalidates the key via background refresh.
      utimesSync(binaryPath, new Date(baseNow - 1_000), new Date(baseNow - 1_000));
      clock = baseNow + 20_000;
      const afterBinaryEdit = readKey();
      expect(await run()).toEqual(first);
      await waitFor(() => readKey() !== afterBinaryEdit);
      expect(stub.calls.creates).toBe(3);

      // Explicit refresh bypasses the cache synchronously and rewrites it.
      await run({ refreshCatalog: true });
      expect(stub.calls.creates).toBe(4);
      const afterRefresh = await run();
      expect(afterRefresh.kind).toBe("ok");
      expect(stub.calls.creates).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses the explicit refresh environment switch", () => {
    expect(shouldRefreshCatalog({ VIBE_REFRESH_CATALOG: "1" })).toBe(true);
    expect(shouldRefreshCatalog({ VIBE_REFRESH_CATALOG: "true" })).toBe(true);
    expect(shouldRefreshCatalog({ VIBE_REFRESH_CATALOG: "yes" })).toBe(true);
    expect(shouldRefreshCatalog({ VIBE_REFRESH_CATALOG: "0" })).toBe(false);
    expect(shouldRefreshCatalog({})).toBe(false);
  });

  it("skips aliases the runtime refuses to switch to", async () => {
    const stub = makeStubCreateAgent({
      models: ["fake-model-a", "fake-model-b"],
      failSetModelFor: new Set(["fake-model-b"]),
    });
    const discovery = await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
    });

    expect(discovery).toMatchObject({
      kind: "ok",
      models: [{ id: "fake-model-a", thinking: [] }],
    });
  });
});

describe("discovery children", () => {
  it("get the startup budget and stay reap-tracked until disposed", async () => {
    const stub = makeStubCreateAgent(noDisplayedDefault);
    let tracked = 0;
    let live = 0;

    await discoverModels({
      createAgent: stub.createAgent,
      projectDir: "/tmp/opencode-discovery",
      startupTimeoutMs: 61_000,
      trackAgent: () => {
        tracked += 1;
        live += 1;
        return () => {
          live -= 1;
        };
      },
    });

    expect(stub.calls.options.map((options) => options.config?.startupTimeoutMs)).toEqual([
      61_000, 61_000, 61_000,
    ]);
    expect(tracked).toBe(3);
    expect(live).toBe(0);
  });

  it("are killed on abort, which spawns nothing more and caches nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-discovery-abort-"));
    try {
      const stub = makeStubCreateAgent(noDisplayedDefault);
      const abort = new AbortController();
      const warnings: string[] = [];
      let kills = 0;

      const discovery = await discoverModels({
        createAgent: async (options) => {
          const agent = await stub.createAgent(options);
          Object.assign(agent.processManager, {
            killAllSync: () => {
              kills += 1;
              return 1;
            },
          });
          return agent;
        },
        projectDir: dir,
        cachePath: join(dir, "catalog.json"),
        signal: abort.signal,
        onWarning: (message) => warnings.push(message),
        // Teardown lands while the first fallback child is starting.
        trackAgent: () => {
          if (stub.calls.creates === 2) abort.abort();
          return () => undefined;
        },
      });

      expect(discovery.kind).toBe("placeholder");
      expect(stub.calls.creates).toBe(2);
      expect(stub.calls.disposed).toBe(2);
      expect(kills).toBe(1);
      expect(warnings).toEqual([]);
      expect(existsSync(join(dir, "catalog.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("discovery teardown", () => {
  it("spawns no fallback child when aborted during a model switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vibe-discovery-abort-switch-"));
    try {
      const levels = { "fake-model-a": ["low"], "fake-model-b": ["max"] };
      const stub = makeStubCreateAgent({
        models: Object.keys(levels),
        thinkingLevelsByModel: levels,
        thinkingByModel: levels,
      });
      const abort = new AbortController();
      const warnings: string[] = [];
      const discovery = await discoverModels({
        createAgent: async (options) => {
          const agent = await stub.createAgent(options);
          return Object.assign(agent, {
            setModel: async () => {
              abort.abort();
              throw new Error("connection closed");
            },
          });
        },
        projectDir: dir,
        cachePath: join(dir, "catalog.json"),
        signal: abort.signal,
        onWarning: (message) => warnings.push(message),
      });

      expect(discovery.kind).toBe("placeholder");
      expect(stub.calls.creates).toBe(1);
      expect(stub.calls.disposed).toBe(1);
      expect(warnings).toEqual([]);
      expect(existsSync(join(dir, "catalog.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("image capability advertisement", () => {
  it.each([
    [false, true, ["text"]],
    [false, undefined, ["text"]],
    [true, false, ["text"]],
    [true, true, ["text", "image"]],
    [true, undefined, ["text", "image"]],
  ] as const)("runtime image=%s, model vision=%s gives %j", (image, vision, expected) => {
    const catalog = buildCatalog({
      kind: "ok",
      image,
      models: [{ id: "m", thinking: [], ...(vision === undefined ? {} : { vision }) }],
    });

    expect(catalog.models[0]?.capabilities.input).toEqual(expected);
  });
});
