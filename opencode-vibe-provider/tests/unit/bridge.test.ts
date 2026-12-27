import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  bridgeEndpoint,
  BRIDGE_MAX_FRAME_BYTES,
  BRIDGE_MAX_BUFFERED_BYTES,
  ENDPOINT_TTL_MS,
  HostBridge,
  sweepStaleEndpoints,
  type BridgeHandlers,
} from "../../src/bridge.js";

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe("bridgeEndpoint", () => {
  it("uses a named pipe on Windows and bounds unix paths to sun_path", () => {
    expect(bridgeEndpoint("win32", "C:\\Temp", "abc")).toEqual({
      kind: "pipe",
      path: "\\\\.\\pipe\\vibe-agent-bridge-abc",
    });
    expect(bridgeEndpoint("linux", "/var/tmp/", "abc123")).toEqual({
      kind: "socket",
      directoryPrefix: "/var/tmp/vibe-agent-abc123-",
    });
    const deep = bridgeEndpoint("darwin", "/very/deep/" + "x".repeat(120), "abc123");
    expect(deep).toEqual({ kind: "socket", directoryPrefix: "/tmp/vibe-agent-abc123-" });
  });
});

function recorder(onHello?: (sessionID: string) => void) {
  const calls: Array<{ sessionID: string; rpcId: string; tool: string; input: unknown }> = [];
  const hellos: string[] = [];
  const closes: string[] = [];
  const handlers: BridgeHandlers = {
    onHello: (sessionID) => {
      hellos.push(sessionID);
      onHello?.(sessionID);
    },
    onCall: (sessionID, rpcId, tool, input) => calls.push({ sessionID, rpcId, tool, input }),
    onCancel: () => undefined,
    onClose: (sessionID) => closes.push(sessionID),
  };
  return { handlers, calls, hellos, closes };
}

async function connectBridge(bridge: HostBridge): Promise<{
  write: (line: string) => void;
  writeRaw: (chunk: string) => void;
  lines: () => string[];
  close: () => void;
  closed: Promise<void>;
  isClosed: () => boolean;
}> {
  const socket = connect(bridge.path);
  socket.setEncoding("utf8");
  socket.on("error", () => undefined);
  const received: string[] = [];
  let buffer = "";
  let closed = false;
  const closedPromise = new Promise<void>((resolve) => {
    socket.once("close", () => {
      closed = true;
      resolve();
    });
  });
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) received.push(line);
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  return {
    write: (line) => socket.write(`${line}\n`),
    writeRaw: (chunk) => socket.write(chunk),
    lines: () => [...received],
    close: () => socket.destroy(),
    closed: closedPromise,
    isClosed: () => closed,
  };
}

function rawSocket(path: string): {
  socket: ReturnType<typeof connect>;
  closed: Promise<void>;
  isClosed: () => boolean;
} {
  const socket = connect(path);
  socket.on("error", () => undefined);
  let closed = false;
  const closedPromise = new Promise<void>((resolve) => {
    socket.once("close", () => {
      closed = true;
      resolve();
    });
  });
  return { socket, closed: closedPromise, isClosed: () => closed };
}

describe("HostBridge handshake", () => {
  it("binds only the token's session, carries calls, and replies", async () => {
    const { handlers, calls, hellos } = recorder();
    const bridge = new HostBridge(
      { binary: "node", script: "/nonexistent/bridge.mjs", name: "test01" },
      handlers,
    );
    await bridge.start();
    try {
      expect(bridge.servers("ses-1")[0]).toMatchObject({
        name: "opencode-host",
        env: [{ name: "VIBE_AGENT_BRIDGE_TOKEN", value: bridge.tokenFor("ses-1") }],
      });
      expect(bridge.servers("ses-1")[0]?.args).toContain("--session=ses-1");

      const rogue = await connectBridge(bridge);
      rogue.write(JSON.stringify({ kind: "hello", token: "wrong", session: "ses-1" }));
      await rogue.closed;
      expect(hellos).toEqual([]);

      const client = await connectBridge(bridge);
      client.write(
        JSON.stringify({ kind: "hello", token: bridge.tokenFor("ses-1"), session: "ses-1" }),
      );
      await vi.waitFor(() => expect(hellos).toEqual(["ses-1"]));
      bridge.sendTools("ses-1", [{ name: "subagent", inputSchema: { type: "object" } }]);
      await vi.waitFor(() => expect(client.lines().some((l) => l.includes('"tools"'))).toBe(true));

      client.write(JSON.stringify({ kind: "call", rpcId: "7", tool: "subagent", input: { task: "x" } }));
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({ sessionID: "ses-1", rpcId: "7", tool: "subagent" });

      bridge.reply("ses-1", "7", { ok: true, content: [{ type: "text", text: "done" }] });
      await vi.waitFor(() =>
        expect(client.lines().some((l) => l.includes('"done"'))).toBe(true),
      );
      client.close();
      rogue.close();
    } finally {
      await bridge.stop();
    }
  });

  it("adds a fresh per-open nonce to bridge descriptor args", async () => {
    const { handlers } = recorder();
    const bridge = new HostBridge(
      { binary: "node", script: "/nonexistent/bridge.mjs", name: "nonce01" },
      handlers,
    );
    await bridge.start();
    try {
      const openOf = (args: readonly string[] | undefined): string | undefined =>
        args?.find((arg) => arg.startsWith("--open="));
      const first = bridge.servers("ses-1")[0];
      const second = bridge.servers("ses-1")[0];
      expect(first?.args).toContain("--session=ses-1");
      expect(openOf(first?.args)).toMatch(/^--open=[0-9a-f]{16}$/);
      expect(openOf(second?.args)).toMatch(/^--open=[0-9a-f]{16}$/);
      expect(openOf(first?.args)).not.toBe(openOf(second?.args));
    } finally {
      await bridge.stop();
    }
  });

  it("disables cleanly when the endpoint cannot be bound", async () => {
    const disabled: string[] = [];
    const { handlers } = recorder();
    const first = new HostBridge(
      { binary: "node", script: "/nonexistent/bridge.mjs", name: "dupe01", onDisabled: (m) => disabled.push(m) },
      handlers,
    );
    await first.start();
    // Windows refuses a second listener on one pipe name. POSIX gives each
    // instance its own directory, so make creating that directory fail.
    if (process.platform !== "win32") vi.stubEnv("TMPDIR", "/nonexistent-vibe-tmp");
    const second = new HostBridge(
      { binary: "node", script: "/nonexistent/bridge.mjs", name: "dupe01", onDisabled: (m) => disabled.push(m) },
      handlers,
    );
    vi.unstubAllEnvs();
    try {
      await second.start();
      expect(disabled).toHaveLength(1);
      expect(second.servers("ses-1")).toEqual([]);
    } finally {
      await first.stop();
      await second.stop();
    }
  });
});

describe("HostBridge resource limits", () => {
  it("handles hello and call frames split across fragmented writes", async () => {
    const { handlers, calls, hellos } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "frag0001",
        handshakeTimeoutMs: 500,
      },
      handlers,
    );
    await bridge.start();
    try {
      const client = await connectBridge(bridge);
      const hello = JSON.stringify({
        kind: "hello",
        token: bridge.tokenFor("ses-frag"),
        session: "ses-frag",
      });
      const helloCut = Math.floor(hello.length / 2);
      client.writeRaw(hello.slice(0, helloCut));
      await delay(15);
      client.writeRaw(`${hello.slice(helloCut)}\n`);
      await vi.waitFor(() => expect(hellos).toEqual(["ses-frag"]));

      const call = JSON.stringify({
        kind: "call",
        rpcId: "9",
        tool: "subagent",
        input: { task: "split" },
      });
      const callCut = Math.floor(call.length / 2);
      client.writeRaw(call.slice(0, callCut));
      await delay(15);
      client.writeRaw(`${call.slice(callCut)}\n`);
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({
        sessionID: "ses-frag",
        rpcId: "9",
        tool: "subagent",
        input: { task: "split" },
      });
      client.close();
    } finally {
      await bridge.stop();
    }
  });

  it("rejects an oversized frame and cleans up the bound session", async () => {
    const { handlers, hellos, closes } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "frame001",
        maxFrameBytes: 256,
        maxBufferedBytes: 1024,
        handshakeTimeoutMs: 1_000,
      },
      handlers,
    );
    await bridge.start();
    try {
      const client = await connectBridge(bridge);
      client.write(
        JSON.stringify({
          kind: "hello",
          token: bridge.tokenFor("ses-frame"),
          session: "ses-frame",
        }),
      );
      await vi.waitFor(() => expect(hellos).toEqual(["ses-frame"]));
      client.write(
        JSON.stringify({
          kind: "call",
          rpcId: "1",
          tool: "subagent",
          input: "x".repeat(400),
        }),
      );
      await vi.waitFor(() => expect(client.isClosed()).toBe(true));
      await vi.waitFor(() => expect(closes).toEqual(["ses-frame"]));
    } finally {
      await bridge.stop();
    }
  });

  it("closes a connection whose buffered partial frame exceeds the buffer limit", async () => {
    const { handlers, hellos, closes } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "buff0001",
        maxFrameBytes: 1_024,
        maxBufferedBytes: 64,
        handshakeTimeoutMs: 1_000,
      },
      handlers,
    );
    await bridge.start();
    try {
      const client = await connectBridge(bridge);
      client.write(
        JSON.stringify({
          kind: "hello",
          token: bridge.tokenFor("ses-buff"),
          session: "ses-buff",
        }),
      );
      await vi.waitFor(() => expect(hellos).toEqual(["ses-buff"]));
      client.writeRaw('{"kind":"call","rpcId":"1","tool":"t","input":"' + "x".repeat(200));
      await vi.waitFor(() => expect(client.isClosed()).toBe(true));
      await vi.waitFor(() => expect(closes).toEqual(["ses-buff"]));
    } finally {
      await bridge.stop();
    }
  });

  it("closes connections that do not complete the handshake in time", async () => {
    const { handlers, hellos } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "time0001",
        handshakeTimeoutMs: 60,
      },
      handlers,
    );
    await bridge.start();
    try {
      const client = await connectBridge(bridge);
      await vi.waitFor(() => expect(client.isClosed()).toBe(true));
      expect(hellos).toEqual([]);
    } finally {
      await bridge.stop();
    }
  });

  it("clears the handshake timer once a valid hello binds the session", async () => {
    let resolveHello: () => void = () => undefined;
    const helloSeen = new Promise<void>((resolve) => {
      resolveHello = resolve;
    });
    const { handlers } = recorder(() => resolveHello());
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const bridge = new HostBridge(
        {
          binary: "node",
          script: "/nonexistent/bridge.mjs",
          name: "time0002",
          handshakeTimeoutMs: 80,
        },
        handlers,
      );
      await bridge.start();
      try {
        const client = await connectBridge(bridge);
        client.write(
          JSON.stringify({
            kind: "hello",
            token: bridge.tokenFor("ses-bound"),
            session: "ses-bound",
          }),
        );
        await helloSeen;
        await vi.advanceTimersByTimeAsync(160);
        expect(client.isClosed()).toBe(false);
        client.close();
      } finally {
        await bridge.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces the connection limit and frees a slot on disconnect", async () => {
    const { handlers, hellos } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "lim00001",
        maxConnections: 2,
        handshakeTimeoutMs: 5_000,
      },
      handlers,
    );
    await bridge.start();
    try {
      const first = await connectBridge(bridge);
      const second = await connectBridge(bridge);
      const third = rawSocket(bridge.path);
      await vi.waitFor(() => expect(third.isClosed()).toBe(true));

      first.close();
      await first.closed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      const fourth = await connectBridge(bridge);
      fourth.write(
        JSON.stringify({
          kind: "hello",
          token: bridge.tokenFor("ses-fourth"),
          session: "ses-fourth",
        }),
      );
      await vi.waitFor(() => expect(hellos).toContain("ses-fourth"));
      fourth.close();
      second.close();
    } finally {
      await bridge.stop();
    }
  });

  it("uses owner-only socket permissions on POSIX", async () => {
    if (process.platform === "win32") return;
    const { handlers } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "perm0001",
      },
      handlers,
    );
    await bridge.start();
    try {
      expect(statSync(bridge.path).mode & 0o777).toBe(0o600);
    } finally {
      await bridge.stop();
    }
  });

  it("closes bound connections and reports close on shutdown", async () => {
    const { handlers, hellos, closes } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "shut0001",
      },
      handlers,
    );
    await bridge.start();
    const client = await connectBridge(bridge);
    client.write(
      JSON.stringify({
        kind: "hello",
        token: bridge.tokenFor("ses-shut"),
        session: "ses-shut",
      }),
    );
    await vi.waitFor(() => expect(hellos).toEqual(["ses-shut"]));
    await bridge.stop();
    await vi.waitFor(() => expect(client.isClosed()).toBe(true));
    await vi.waitFor(() => expect(closes).toEqual(["ses-shut"]));
    if (process.platform !== "win32") {
      expect(existsSync(bridge.path)).toBe(false);
    }
  });

  it("keeps the exported default limits in a bounded, usable range", () => {
    expect(BRIDGE_MAX_FRAME_BYTES).toBeGreaterThanOrEqual(1_024 * 1_024);
    expect(BRIDGE_MAX_BUFFERED_BYTES).toBeGreaterThanOrEqual(BRIDGE_MAX_FRAME_BYTES);
  });
});

describe("HostBridge duplicate bindings", () => {
  it("replaces a bound connection, keeps the newer binding, and cleans up once", async () => {
    const { handlers, calls, hellos, closes } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "dup00002",
        handshakeTimeoutMs: 2_000,
      },
      handlers,
    );
    await bridge.start();
    try {
      const hello = JSON.stringify({
        kind: "hello",
        token: bridge.tokenFor("ses-dup"),
        session: "ses-dup",
      });
      const older = await connectBridge(bridge);
      older.write(hello);
      await vi.waitFor(() => expect(hellos).toEqual(["ses-dup"]));

      const newer = await connectBridge(bridge);
      newer.write(hello);
      await vi.waitFor(() => expect(hellos).toEqual(["ses-dup", "ses-dup"]));

      // The stale socket is closed by the handoff; its close must not delete
      // the newer binding or report the session closed.
      await vi.waitFor(() => expect(older.isClosed()).toBe(true));
      expect(closes).toEqual([]);

      bridge.reply("ses-dup", "1", { ok: true, content: [{ type: "text", text: "to-newer" }] });
      await vi.waitFor(() =>
        expect(newer.lines().some((line) => line.includes("to-newer"))).toBe(true),
      );
      expect(newer.isClosed()).toBe(false);

      newer.write(JSON.stringify({ kind: "call", rpcId: "2", tool: "subagent", input: {} }));
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      expect(calls[0]).toMatchObject({ sessionID: "ses-dup", rpcId: "2" });

      newer.close();
      await vi.waitFor(() => expect(closes).toEqual(["ses-dup"]));

      // Reconnect after the final close binds a fresh connection.
      const reconnected = await connectBridge(bridge);
      reconnected.write(hello);
      await vi.waitFor(() => expect(hellos).toHaveLength(3));
      bridge.reply("ses-dup", "3", { ok: true, content: [{ type: "text", text: "third" }] });
      await vi.waitFor(() =>
        expect(reconnected.lines().some((line) => line.includes("third"))).toBe(true),
      );
      reconnected.close();
      await vi.waitFor(() => expect(closes).toEqual(["ses-dup", "ses-dup"]));
    } finally {
      await bridge.stop();
    }
  });
});

function helloFrame(bridge: HostBridge, session: string, token = bridge.tokenFor(session)): string {
  return JSON.stringify({ kind: "hello", token, session });
}

describe("HostBridge token check", () => {
  it("rejects an equal-length multi-byte token without throwing", async () => {
    const errors: string[] = [];
    const { handlers, hellos } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "utf80001",
        onFrameError: (m) => errors.push(m),
      },
      handlers,
    );
    const presents = (token: string): boolean =>
      (bridge as unknown as { presents(presented: string, sessionID: string): boolean }).presents(
        token,
        "ses-1",
      );
    const expected = bridge.tokenFor("ses-1");
    const wide = [
      "\u00e9".repeat(expected.length),
      `${expected.slice(0, -1)}\u00e9`,
    ];
    for (const token of wide) {
      expect(token.length).toBe(expected.length);
      expect(presents(token)).toBe(false);
    }
    expect(presents(expected)).toBe(true);

    await bridge.start();
    try {
      const client = await connectBridge(bridge);
      client.write(helloFrame(bridge, "ses-1", wide[0]));
      await client.closed;
      expect(hellos).toEqual([]);
      expect(errors).toEqual([]); // An ordinary refusal, not a handler error.
    } finally {
      await bridge.stop();
    }
  });
});

describe("HostBridge bad frames", () => {
  it.each([
    ["truncated JSON", "bad00001", '{"kind":"hello","token":"SECRET-TOKEN",'],
    ["a JSON null", "bad00002", "null"],
    ["a JSON array", "bad00003", "[1]"],
  ])("drops only the sending connection on %s", async (_label, name, frame) => {
    const errors: string[] = [];
    const { handlers, hellos } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name,
        onFrameError: (m) => errors.push(m),
      },
      handlers,
    );
    await bridge.start();
    try {
      const bad = await connectBridge(bridge);
      bad.write(frame);
      await bad.closed;
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("dropped a connection");
      expect(errors[0]).not.toContain("SECRET-TOKEN");

      const good = await connectBridge(bridge);
      good.write(helloFrame(bridge, "ses-after"));
      await vi.waitFor(() => expect(hellos).toEqual(["ses-after"]));
      good.close();
    } finally {
      await bridge.stop();
    }
  });

  it("survives a throwing handler and logger, reports close once and accepts a reconnect", async () => {
    const errors: string[] = [];
    const { handlers, hellos, closes } = recorder();
    const bridge = new HostBridge(
      {
        binary: "node",
        script: "/nonexistent/bridge.mjs",
        name: "throw001",
        onFrameError: (m) => {
          errors.push(m);
          throw new Error("logger down");
        },
      },
      {
        ...handlers,
        onCall: () => {
          throw new Error("SECRET-INPUT");
        },
      },
    );
    await bridge.start();
    try {
      const client = await connectBridge(bridge);
      client.write(helloFrame(bridge, "ses-throw"));
      await vi.waitFor(() => expect(hellos).toEqual(["ses-throw"]));
      client.write(JSON.stringify({ kind: "call", rpcId: "1", tool: "subagent", input: {} }));
      await client.closed;
      await vi.waitFor(() => expect(closes).toEqual(["ses-throw"]));
      expect(errors).toEqual(["host-tools bridge dropped a connection (Error)"]);

      const again = await connectBridge(bridge);
      again.write(helloFrame(bridge, "ses-throw"));
      await vi.waitFor(() => expect(hellos).toHaveLength(2));
      again.close();
    } finally {
      await bridge.stop();
    }
  });
});

describe("HostBridge POSIX socket directory", () => {
  const posix = it.skipIf(process.platform === "win32");
  const options = (name: string) => ({
    binary: "node",
    script: "/nonexistent/bridge.mjs",
    name,
  });

  posix("creates a private 0700 directory per instance and removes it on stop", async () => {
    const { handlers } = recorder();
    const first = new HostBridge(options("0123456789abcdef"), handlers);
    const second = new HostBridge(options("0123456789abcdef"), handlers);
    await first.start();
    await second.start();
    const firstDir = dirname(first.path);
    const secondDir = dirname(second.path);
    try {
      expect(firstDir).not.toBe(secondDir);
      expect(statSync(firstDir).mode & 0o777).toBe(0o700);
      expect(statSync(secondDir).mode & 0o777).toBe(0o700);
      expect(statSync(first.path).isSocket()).toBe(true);
      await first.stop();
      expect(existsSync(firstDir)).toBe(false);
      expect(existsSync(secondDir)).toBe(true);
    } finally {
      await first.stop();
      await second.stop();
    }
    expect(existsSync(secondDir)).toBe(false);
  });

  posix("sweeps stale directories of both name shapes and keeps a live one", async () => {
    const root = mkdtempSync("/tmp/vbt-");
    const current = mkdtempSync(join(root, "vibe-agent-0123456789abcdef-"));
    const legacy = join(root, "vibe-agent-fedcba9876543210");
    mkdirSync(legacy);
    const { handlers } = recorder();
    vi.stubEnv("TMPDIR", root);
    const live = new HostBridge(options("00112233445566aa"), handlers);
    vi.unstubAllEnvs();
    try {
      await live.start();
      await sweepStaleEndpoints(root, Date.now() + 2 * ENDPOINT_TTL_MS);
      expect(existsSync(current)).toBe(false);
      expect(existsSync(legacy)).toBe(false);
      expect(existsSync(live.path)).toBe(true);
    } finally {
      await live.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
