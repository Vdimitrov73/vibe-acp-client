import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOT_INSTALLED_TEXT,
  OUTDATED_MODEL,
  OUTDATED_TEXT,
  NOT_INSTALLED_MODEL,
  type Discovery,
  type DiscoveryDeps,
} from "../../src/discovery.js";
import { createTuiPlugin, TOAST_TITLE, TUI_PLUGIN_ID } from "../../src/tui.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-tui-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeContext(over: {
  readonly options?: unknown;
  readonly configGet?: unknown;
  readonly rpc?: {
    readonly pending?: unknown;
    readonly on?: unknown;
  };
} = {}) {
  const toasts: Array<Record<string, unknown>> = [];
  const handlers: Array<(payload: unknown) => void> = [];
  const unsubscribe = vi.fn();
  const on = vi.fn((name: string, handler: (payload: unknown) => void) => {
    expect(name).toBe("notice");
    handlers.push(handler);
    return unsubscribe;
  });
  const pending = over.rpc?.pending ?? vi.fn(async () => ({ notices: [] }));
  const rpc = vi.fn(() => ({
    pending,
    events: { on: over.rpc?.on ?? on },
  }));
  const client: Record<string, unknown> = { rpc };
  if (over.configGet !== undefined) client["config"] = { get: over.configGet };
  const ctx = {
    options: over.options ?? {},
    location: { directory: dir },
    client,
    ui: { toast: { show: (options: Record<string, unknown>) => toasts.push(options) } },
  };
  return { ctx, toasts, handlers, unsubscribe, rpc, pending, on };
}

async function waitFor(check: () => void, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      check();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

const healthyDiscovery = async () => ({
  kind: "ok" as const,
  image: true,
  models: [{ id: "fake-model-a", thinking: ["low", "high"] }],
});

describe("TUI entrypoint toast notifications", () => {
  it("exports a plugin definition with setup", () => {
    expect(TOAST_TITLE).toBe("Vibe Agent");
    expect(TUI_PLUGIN_ID).toContain("opencode-vibe-provider");
  });

  it("shows nothing when the runtime and settings are healthy", async () => {
    const { ctx, toasts, pending } = makeContext();
    const plugin = createTuiPlugin({
      settingsPath: join(dir, "vibe-agent.json"),
      catalogCachePath: join(dir, "catalog.json"),
      discover: healthyDiscovery,
    });
    const cleanup = await plugin.setup(ctx as never);
    await waitFor(() => expect(pending).toHaveBeenCalled());
    expect(toasts).toEqual([]);
    await cleanup?.();
  });

  it("shows one error toast with the install command when vibe-acp is missing", async () => {
    const { ctx, toasts } = makeContext();
    const plugin = createTuiPlugin({
      settingsPath: join(dir, "vibe-agent.json"),
      catalogCachePath: join(dir, "catalog.json"),
      discover: async () => ({
        kind: "placeholder",
        modelId: NOT_INSTALLED_MODEL,
        text: NOT_INSTALLED_TEXT,
      }),
    });
    const cleanup = await plugin.setup(ctx as never);
    await waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]).toMatchObject({ title: "Vibe Agent", variant: "error" });
    expect(String(toasts[0]?.["message"])).toContain("uv tool install mistral-vibe");
    expect(String(toasts[0]?.["message"])).toContain("vibe --setup");
    await cleanup?.();
  });

  it("shows one warning toast with the upgrade command when vibe-acp is outdated", async () => {
    const { ctx, toasts } = makeContext();
    const plugin = createTuiPlugin({
      settingsPath: join(dir, "vibe-agent.json"),
      catalogCachePath: join(dir, "catalog.json"),
      discover: async () => ({
        kind: "placeholder",
        modelId: OUTDATED_MODEL,
        text: OUTDATED_TEXT,
      }),
    });
    const cleanup = await plugin.setup(ctx as never);
    await waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]).toMatchObject({ title: "Vibe Agent", variant: "warning" });
    expect(String(toasts[0]?.["message"])).toContain("uv tool upgrade mistral-vibe");
    await cleanup?.();
  });

  it("shows one warning toast for ignored vibe-agent.json keys", async () => {
    const settings = join(dir, "vibe-agent.json");
    writeFileSync(
      settings,
      JSON.stringify({ bogusKey: 1, idleTimeout: "later", prestart: "yes" }),
      "utf8",
    );
    const { ctx, toasts } = makeContext();
    const plugin = createTuiPlugin({
      settingsPath: settings,
      catalogCachePath: join(dir, "catalog.json"),
      discover: healthyDiscovery,
    });
    const cleanup = await plugin.setup(ctx as never);
    await waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]).toMatchObject({ title: "Vibe Agent", variant: "warning" });
    const message = String(toasts[0]?.["message"]);
    expect(message).toContain("vibe-agent.json");
    expect(message).toContain("bogusKey");
    expect(message).toContain("idleTimeout");
    expect(message).toContain("prestart");
    await cleanup?.();
  });

  it("relays server warnings once per notice without duplicating startup warnings", async () => {
    const settings = join(dir, "vibe-agent.json");
    writeFileSync(settings, JSON.stringify({ bogusKey: 1 }), "utf8");
    const pending = vi.fn(async () => ({
      notices: [
        { level: "warning", message: `${settings}: unknown key "bogusKey" is ignored` },
        {
          level: "warning",
          message: "Vibe allowance spent; turns now draw on PAYG top-up credit (resets 2099-01-01).",
        },
        {
          level: "warning",
          message:
            'vibe-agent: VIBE_AGENT_BRIDGE_BINARY="/missing" did not resolve to an executable Node.js; host-tools bridge disabled.',
        },
        {
          level: "warning",
          message: "Vibe allowance spent; turns now draw on PAYG top-up credit (resets 2099-01-01).",
        },
      ],
    }));
    const { ctx, toasts, handlers, unsubscribe } = makeContext({ rpc: { pending } });
    const plugin = createTuiPlugin({
      settingsPath: settings,
      catalogCachePath: join(dir, "catalog.json"),
      discover: healthyDiscovery,
    });
    const cleanup = await plugin.setup(ctx as never);
    // One startup warning toast, then each distinct server warning once.
    await waitFor(() => {
      expect(pending).toHaveBeenCalled();
      expect(handlers).toHaveLength(1);
      expect(toasts).toHaveLength(3);
    });
    expect(toasts[0]).toMatchObject({ title: "Vibe Agent", variant: "warning" });
    expect(String(toasts[0]?.["message"])).toContain("bogusKey");
    expect(toasts[1]?.["message"]).toContain("allowance spent");
    expect(toasts[2]?.["message"]).toContain("host-tools bridge disabled");

    // Live relay dedupes repeats and ignores startup-owned notices.
    handlers[0]?.({
      data: {
        level: "warning",
        message: "Vibe allowance spent; turns now draw on PAYG top-up credit (resets 2099-01-01).",
      },
    });
    handlers[0]?.({
      data: {
        level: "warning",
        message: `${settings}: unknown key "bogusKey" is ignored`,
      },
    });
    handlers[0]?.({
      data: { level: "error", message: "A new server-side error arrived." },
    });
    expect(toasts).toHaveLength(4);
    expect(toasts[3]).toMatchObject({ title: "Vibe Agent", variant: "error" });
    expect(toasts[3]?.["message"]).toBe("A new server-side error arrived.");

    await cleanup?.();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    handlers[0]?.({ data: { level: "warning", message: "After cleanup." } });
    expect(toasts).toHaveLength(4);
  });

  it("reads plugin options from the TUI config API when ctx.options is empty", async () => {
    const fakeBinary = join(dir, "fake-vibe-acp");
    writeFileSync(fakeBinary, "#!/bin/sh\n", "utf8");
    const configGet = vi.fn(async () => [
      {
        type: "document",
        path: join(dir, "opencode.json"),
        info: {
          plugins: [
            {
              package: "opencode-vibe-provider",
              options: {
                binary: fakeBinary,
                args: ["--scenario", "stream"],
                minVersion: null,
              },
            },
          ],
        },
      },
    ]);
    const discover = vi.fn(async (_deps: DiscoveryDeps) => healthyDiscovery());
    const { ctx, toasts } = makeContext({ options: {}, configGet });
    const plugin = createTuiPlugin({
      settingsPath: join(dir, "vibe-agent.json"),
      catalogCachePath: join(dir, "catalog.json"),
      discover,
    });
    const cleanup = await plugin.setup(ctx as never);
    await waitFor(() => expect(discover).toHaveBeenCalled());
    expect(configGet).toHaveBeenCalledWith({ location: { directory: dir } });
    const calledWith = discover.mock.calls[0]?.[0];
    expect(calledWith?.executablePath).toBe(fakeBinary);
    expect(calledWith?.agentArgs).toEqual(["--scenario", "stream"]);
    expect(calledWith?.minVersion).toBeNull();
    expect(calledWith?.cacheKey).toBe(fakeBinary);
    expect(toasts).toEqual([]);
    await cleanup?.();
  });

  it("matches versioned provider specs and ignores foreign scoped packages", async () => {
    const fakeBinary = join(dir, "fake-vibe-acp");
    const foreignBinary = join(dir, "foreign-vibe-acp");
    writeFileSync(fakeBinary, "#!/bin/sh\n", "utf8");
    writeFileSync(foreignBinary, "#!/bin/sh\n", "utf8");
    const configGet = vi.fn(async () => [
      {
        type: "document",
        path: join(dir, "opencode.json"),
        info: {
          plugins: [
            {
              package: "opencode-vibe-provider@0.5.6",
              options: {
                binary: fakeBinary,
                args: ["--scenario", "stream"],
                minVersion: null,
              },
            },
            {
              package: "@evil/opencode-vibe-provider",
              options: {
                binary: foreignBinary,
                minVersion: false,
              },
            },
          ],
        },
      },
    ]);
    const discover = vi.fn(async (_deps: DiscoveryDeps) => healthyDiscovery());
    const { ctx, toasts } = makeContext({ options: {}, configGet });
    const plugin = createTuiPlugin({
      settingsPath: join(dir, "vibe-agent.json"),
      catalogCachePath: join(dir, "catalog.json"),
      discover,
    });
    const cleanup = await plugin.setup(ctx as never);
    await waitFor(() => expect(discover).toHaveBeenCalled());
    const calledWith = discover.mock.calls[0]?.[0];
    expect(calledWith?.executablePath).toBe(fakeBinary);
    expect(calledWith?.agentArgs).toEqual(["--scenario", "stream"]);
    expect(calledWith?.minVersion).toBeNull();
    expect(toasts).toEqual([]);
    await cleanup?.();
  });

  it("does not block setup() completion on slow discovery", async () => {
    let resolveDiscovery!: (discovery: Discovery) => void;
    const discover = vi.fn(
      (_deps: DiscoveryDeps) =>
        new Promise<Discovery>((resolve) => {
          resolveDiscovery = resolve;
        }),
    );
    const { ctx, toasts } = makeContext({ options: {} });
    const plugin = createTuiPlugin({
      settingsPath: join(dir, "vibe-agent.json"),
      catalogCachePath: join(dir, "catalog.json"),
      discover,
    });
    const timeout = Symbol("timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<typeof timeout>((resolve) => {
      timer = setTimeout(() => resolve(timeout), 1_000);
    });
    const result = await Promise.race([
      plugin.setup(ctx as never),
      timeoutPromise,
    ]);
    if (timer !== undefined) clearTimeout(timer);
    expect(result).not.toBe(timeout);
    if (result === timeout) throw new Error("setup blocked on discovery");
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    await result?.();
    resolveDiscovery({
      kind: "placeholder",
      modelId: NOT_INSTALLED_MODEL,
      text: NOT_INSTALLED_TEXT,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toasts).toEqual([]);
  });
});
