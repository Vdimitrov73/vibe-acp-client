/**
 * Child-side bridge limits: `bridge.mjs` is a standalone stdio MCP child over
 * both Vibe stdin/stdout and the plugin pipe. These tests spawn it against a
 * local fake plugin socket and cover fragmented/coalesced NDJSON frames,
 * normal shutdown, and frame/buffer overflow on both input paths.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeEndpoint } from "../../src/bridge.js";

const SCRIPT = fileURLToPath(new URL("../../src/bridge.mjs", import.meta.url));
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

interface BridgeProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stdoutLines: string[];
  stderr: () => string;
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop: () => Promise<void>;
}

interface PluginServer {
  readonly path: string;
  readonly peer: Promise<Socket>;
  readonly peerLines: string[];
  isClosed: (socket: Socket) => boolean;
  close: () => Promise<void>;
}

const processes: BridgeProcess[] = [];
const pluginServers: PluginServer[] = [];
const ownedDirs: string[] = [];
const ownedPaths: string[] = [];

afterEach(async () => {
  for (const proc of processes.splice(0)) await proc.stop();
  for (const server of pluginServers.splice(0)) await server.close();
  for (const dir of ownedDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup.
    }
  }
  for (const owned of ownedPaths.splice(0)) {
    try {
      rmSync(owned, { force: true });
    } catch {
      // Best effort cleanup.
    }
  }
});

async function openPluginServer(): Promise<PluginServer> {
  const name = randomBytes(8).toString("hex");
  const endpoint = bridgeEndpoint(process.platform, tmpdir(), name);
  let socketPath: string;
  if (endpoint.kind === "socket") {
    const directory = mkdtempSync(endpoint.directoryPrefix);
    ownedDirs.push(directory);
    socketPath = join(directory, "s.sock");
  } else {
    socketPath = endpoint.path;
  }
  ownedPaths.push(socketPath);
  const sockets: Socket[] = [];
  const closed = new Set<Socket>();
  const peerLines: string[] = [];
  let resolvePeer!: (socket: Socket) => void;
  const peer = new Promise<Socket>((resolve) => {
    resolvePeer = resolve;
  });
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) peerLines.push(line);
      }
    });
    socket.on("error", () => undefined);
    socket.once("close", () => {
      closed.add(socket);
    });
    resolvePeer(socket);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeAllListeners("error");
      resolve();
    });
  });
  const handle: PluginServer = {
    path: socketPath,
    peer,
    peerLines,
    isClosed: (socket) => closed.has(socket),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
  pluginServers.push(handle);
  return handle;
}

function spawnBridge(pluginPath: string): BridgeProcess {
  const child = spawn(
    process.execPath,
    [SCRIPT, `--socket=${pluginPath}`, "--session=ses-script"],
    {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, VIBE_AGENT_BRIDGE_TOKEN: "test-token" },
    },
  );
  const stdoutLines: string[] = [];
  let outBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    outBuffer += chunk;
    let index: number;
    while ((index = outBuffer.indexOf("\n")) >= 0) {
      const line = outBuffer.slice(0, index).trim();
      outBuffer = outBuffer.slice(index + 1);
      if (line.length > 0) stdoutLines.push(line);
    }
  });
  let stderrText = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });
  child.stdin.on("error", () => undefined);
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    },
  );
  const proc: BridgeProcess = {
    child,
    stdoutLines,
    stderr: () => stderrText,
    exit,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await exit;
    },
  };
  processes.push(proc);
  return proc;
}

async function connectedBridge(): Promise<{
  proc: BridgeProcess;
  server: PluginServer;
  peer: Socket;
}> {
  const server = await openPluginServer();
  const proc = spawnBridge(server.path);
  const peer = await server.peer;
  await vi.waitFor(() => expect(server.peerLines.length).toBeGreaterThanOrEqual(1));
  const hello = JSON.parse(server.peerLines[0] as string) as Record<string, unknown>;
  expect(hello).toMatchObject({
    kind: "hello",
    token: "test-token",
    session: "ses-script",
  });
  expect(typeof hello.pid).toBe("number");
  return { proc, server, peer };
}

describe("bridge.mjs child-side limits", () => {
  it("handles fragmented and coalesced frames and exits cleanly on EOF", async () => {
    const { proc, server, peer } = await connectedBridge();
    try {
      const initialize = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      });
      const cut = Math.floor(initialize.length / 2);
      proc.child.stdin.write(initialize.slice(0, cut));
      await delay(15);
      const ping1 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
      const ping2 = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" });
      proc.child.stdin.write(`${initialize.slice(cut)}\n${ping1}\n${ping2}\n`);
      await vi.waitFor(() => expect(proc.stdoutLines.length).toBeGreaterThanOrEqual(3));
      const responses = proc.stdoutLines.map(
        (line) => JSON.parse(line) as Record<string, unknown>,
      );
      expect(responses.map((response) => response["id"])).toEqual([1, 2, 3]);
      expect(responses[0]?.["result"]).toMatchObject({
        serverInfo: { name: "opencode-host-bridge" },
      });

      // tools/list waits for the plugin's list; a fragmented tools frame
      // releases exactly that request.
      proc.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" })}\n`,
      );
      await delay(20);
      expect(proc.stdoutLines).toHaveLength(3);
      const toolsFrame = JSON.stringify({
        kind: "tools",
        tools: [{ name: "subagent", inputSchema: { type: "object" } }],
      });
      const toolsCut = Math.floor(toolsFrame.length / 2);
      peer.write(toolsFrame.slice(0, toolsCut));
      await delay(15);
      peer.write(`${toolsFrame.slice(toolsCut)}\n`);
      await vi.waitFor(() => expect(proc.stdoutLines.length).toBeGreaterThanOrEqual(4));
      const listOne = JSON.parse(proc.stdoutLines[3] as string) as {
        id?: unknown;
        result?: { tools?: Array<{ name?: string }> };
      };
      expect(listOne.id).toBe(4);
      expect(listOne.result?.tools?.map((tool) => tool.name)).toEqual(["subagent"]);

      // Multiple plugin frames in one chunk: the last tools frame wins.
      const toolAlpha = JSON.stringify({
        kind: "tools",
        tools: [{ name: "alpha", inputSchema: { type: "object" } }],
      });
      const toolBeta = JSON.stringify({
        kind: "tools",
        tools: [{ name: "beta", inputSchema: { type: "object" } }],
      });
      peer.write(`${toolAlpha}\n${toolBeta}\n`);
      proc.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })}\n`,
      );
      await vi.waitFor(() => expect(proc.stdoutLines.length).toBeGreaterThanOrEqual(5));
      const listTwo = JSON.parse(proc.stdoutLines[4] as string) as {
        result?: { tools?: Array<{ name?: string }> };
      };
      expect(listTwo.result?.tools?.map((tool) => tool.name)).toEqual(["beta"]);

      peer.destroy();
      proc.child.stdin.end();
      await expect(proc.exit).resolves.toEqual({ code: 0, signal: null });
    } finally {
      await proc.stop();
      await server.close();
    }
  });

  it("terminates on an oversized complete frame on either pipe and closes the plugin pipe", async () => {
    const cases = [
      {
        name: "stdio",
        frame: `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${"x".repeat(MAX_FRAME_BYTES)}"}}\n`,
        expected: `stdio frame exceeded ${MAX_FRAME_BYTES} bytes`,
        send: (proc: BridgeProcess, peer: Socket, frame: string) => proc.child.stdin.write(frame),
      },
      {
        name: "plugin",
        frame: `{"kind":"tools","tools":[{"name":"p","description":"${"x".repeat(MAX_FRAME_BYTES)}"}]}\n`,
        expected: `plugin pipe frame exceeded ${MAX_FRAME_BYTES} bytes`,
        send: (_proc: BridgeProcess, peer: Socket, frame: string) => peer.write(frame),
      },
    ] as const;
    for (const testCase of cases) {
      const { proc, server, peer } = await connectedBridge();
      try {
        testCase.send(proc, peer, testCase.frame);
        await expect(proc.exit, testCase.name).resolves.toMatchObject({ code: 1 });
        expect(proc.stderr(), testCase.name).toContain(testCase.expected);
        await vi.waitFor(() => expect(server.isClosed(peer)).toBe(true));
      } finally {
        await proc.stop();
        await server.close();
      }
    }
  });

  it("terminates on an oversized unterminated buffer on either pipe", async () => {
    const cases = [
      {
        name: "stdio",
        frame: `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${"x".repeat(MAX_BUFFERED_BYTES)}`,
        expected: `stdio input exceeded ${MAX_BUFFERED_BYTES} bytes without a newline`,
        send: (proc: BridgeProcess, peer: Socket, frame: string) => proc.child.stdin.write(frame),
      },
      {
        name: "plugin",
        frame: `{"kind":"tools","tools":[{"name":"p","description":"${"x".repeat(MAX_BUFFERED_BYTES)}`,
        expected: `plugin pipe input exceeded ${MAX_BUFFERED_BYTES} bytes without a newline`,
        send: (_proc: BridgeProcess, peer: Socket, frame: string) => peer.write(frame),
      },
    ] as const;
    for (const testCase of cases) {
      const { proc, server, peer } = await connectedBridge();
      try {
        testCase.send(proc, peer, testCase.frame);
        await expect(proc.exit, testCase.name).resolves.toMatchObject({ code: 1 });
        expect(proc.stderr(), testCase.name).toContain(testCase.expected);
        await vi.waitFor(() => expect(server.isClosed(peer)).toBe(true));
      } finally {
        await proc.stop();
        await server.close();
      }
    }
  });
});
