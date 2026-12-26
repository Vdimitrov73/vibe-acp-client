/**
 * Plugin side of the private host-tool bridge (Phase 3, R15), adapted from
 * PVLPM/opencode-vibe-agent `src/acp/bridge.ts` (MIT License; see NOTICE).
 *
 * One listener per plugin generation on a random local pipe (named pipe on
 * Windows, unix socket elsewhere). Vibe spawns `bridge.mjs` per session
 * from the `mcpServers` descriptor `servers()` builds: pipe path and
 * OpenCode session id in argv, per-session HMAC token in env only. A
 * connection presenting anything else is closed before binding. All
 * decisions (advertising, parking, answering) live in the registry; this
 * module owns transport + descriptor only. Bind failure disables the
 * bridge (provider keeps serving native-tool turns) via `onDisabled`.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { McpServerEntry } from "vibe-acp-client/vibe";

export const BRIDGE_TOKEN_ENV = "VIBE_AGENT_BRIDGE_TOKEN";
export const BRIDGE_SERVER = "opencode-host";
export const SOCKET_PATH_MAX = 103;
export const ENDPOINT_TTL_MS = 30 * 60 * 1000;
/** Maximum bytes in one newline-delimited JSON frame (excluding the newline). */
export const BRIDGE_MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** Maximum bytes buffered for an incomplete frame before the connection closes. */
export const BRIDGE_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** Maximum time a new connection has to present a valid hello frame. */
export const BRIDGE_HANDSHAKE_TIMEOUT_MS = 5_000;
/** Maximum simultaneously accepted bridge connections. */
export const BRIDGE_MAX_CONNECTIONS = 64;
const PROBE_MS = 1000;
const SWEEP_LIMIT = 200;
const ENDPOINT_FILE = /^vibe-agent-bridge-[0-9a-f]{16}\.sock$/;
const ENDPOINT_DIRECTORY = /^vibe-agent-[0-9a-f]{16}$/;

export interface BridgeEndpoint {
  readonly path: string;
  readonly directory?: string;
}

export function bridgeEndpoint(
  platform: NodeJS.Platform,
  temp: string,
  name: string,
): BridgeEndpoint {
  if (platform === "win32") return { path: `\\\\.\\pipe\\vibe-agent-bridge-${name}` };
  const trimmed = temp.endsWith("/") ? temp.slice(0, -1) : temp;
  const nested = `${trimmed}/vibe-agent-bridge-${name}.sock`;
  if (Buffer.byteLength(nested) <= SOCKET_PATH_MAX) return { path: nested };
  const directory = `/tmp/vibe-agent-${name}`;
  return { path: `${directory}/s.sock`, directory };
}

export interface BridgeTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
}

export type BridgeBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string };

export type BridgeResult =
  | { readonly ok: true; readonly content: readonly BridgeBlock[] }
  | { readonly ok: false; readonly isError: true; readonly content: readonly BridgeBlock[] };

export interface BridgeTransport {
  readonly id: object;
  reply(rpcId: string, result: BridgeResult): void;
  tools(list: readonly BridgeTool[]): void;
}

export interface BridgeHandlers {
  onHello(sessionID: string, transport: BridgeTransport): void;
  onCall(sessionID: string, rpcId: string, tool: string, input: unknown): void;
  onCancel(sessionID: string, rpcId: string): void;
  onClose(sessionID: string): void;
}

export interface BridgeOptions {
  readonly binary: string;
  readonly script: string;
  readonly name?: string;
  readonly onDisabled?: (message: string) => void;
  readonly maxFrameBytes?: number;
  readonly maxBufferedBytes?: number;
  readonly handshakeTimeoutMs?: number;
  readonly maxConnections?: number;
}

function alive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const done = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(true), PROBE_MS); // timeout = treated alive
    timer.unref?.();
    socket.once("connect", () => {
      clearTimeout(timer);
      done(true);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/** Removes dead leftover endpoints in `root` (shape + age + liveness probe). */
export async function sweepStaleEndpoints(root: string, now: number = Date.now()): Promise<void> {
  if (process.platform === "win32") return;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const horizon = now - ENDPOINT_TTL_MS;
  const uid = process.getuid?.();
  const leftovers: Array<{ path: string; socket: string }> = [];
  for (const name of names) {
    if (leftovers.length >= SWEEP_LIMIT) break;
    const directory = ENDPOINT_DIRECTORY.test(name);
    if (!directory && !ENDPOINT_FILE.test(name)) continue;
    const path = join(root, name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || stat.mtimeMs >= horizon) continue;
    if (uid !== undefined && stat.uid !== uid) continue;
    leftovers.push({
      path,
      socket: directory ? join(path, "s.sock") : path,
    });
  }
  const answers = await Promise.all(leftovers.map((entry) => alive(entry.socket)));
  for (const [index, entry] of leftovers.entries()) {
    if (answers[index] === true) continue;
    try {
      rmSync(entry.path, { recursive: true, force: true });
    } catch {
      // Next activation asks again.
    }
  }
}

interface BoundSocket {
  readonly sessionID: string;
  readonly socket: Socket;
  readonly transport: BridgeTransport;
}

export class HostBridge {
  readonly path: string;
  private readonly secret = randomBytes(32);
  private readonly endpoint: BridgeEndpoint;
  private server: Server | undefined;
  private started: Promise<void> | undefined;
  private readonly bound = new Map<string, BoundSocket>();
  private readonly sockets = new Set<Socket>();
  private readonly maxFrameBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxConnections: number;

  constructor(
    private readonly options: BridgeOptions,
    private readonly handlers: BridgeHandlers,
  ) {
    const name = options.name ?? randomBytes(8).toString("hex");
    this.endpoint = bridgeEndpoint(process.platform, tmpdir(), name);
    this.path = this.endpoint.path;
    this.maxFrameBytes = options.maxFrameBytes ?? BRIDGE_MAX_FRAME_BYTES;
    this.maxBufferedBytes = options.maxBufferedBytes ?? BRIDGE_MAX_BUFFERED_BYTES;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? BRIDGE_HANDSHAKE_TIMEOUT_MS;
    this.maxConnections = options.maxConnections ?? BRIDGE_MAX_CONNECTIONS;
  }

  get prefix(): string {
    return `mcp_${BRIDGE_SERVER.replace(/[^A-Za-z0-9_]/g, "_")}.`;
  }

  tokenFor(sessionID: string): string {
    return createHmac("sha256", this.secret).update(sessionID).digest("hex");
  }

  private presents(presented: string, sessionID: string): boolean {
    const expected = this.tokenFor(sessionID);
    if (presented.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"));
  }

  /** Descriptor Vibe spawns for one session; `[]` while the bridge is disabled. */
  servers(sessionID: string): McpServerEntry[] {
    if (this.server === undefined) return [];
    return [
      {
        name: BRIDGE_SERVER,
        command: this.options.binary,
        args: [
          this.options.script,
          `--socket=${this.path}`,
          `--session=${sessionID}`,
          `--open=${randomBytes(8).toString("hex")}`,
        ],
        env: [{ name: BRIDGE_TOKEN_ENV, value: this.tokenFor(sessionID) }],
      },
    ];
  }

  /** Sends the advertised tool list to a bound session's bridge, if connected. */
  sendTools(sessionID: string, tools: readonly BridgeTool[]): void {
    this.writeFrame(sessionID, { kind: "tools", tools: [...tools] });
  }

  reply(sessionID: string, rpcId: string, result: BridgeResult): void {
    this.writeFrame(sessionID, { kind: "result", rpcId, ...result });
  }

  private writeFrame(sessionID: string, frame: unknown): void {
    const target = this.bound.get(sessionID);
    if (target === undefined) return;
    try {
      target.socket.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // The park's abandonment paths settle its caller.
    }
  }

  async start(): Promise<void> {
    this.started ??= (async () => {
      await sweepStaleEndpoints(dirname(this.endpoint.directory ?? this.path));
      if (this.endpoint.directory !== undefined) {
        mkdirSync(this.endpoint.directory, { recursive: true, mode: 0o700 });
      }
      const server = createServer((socket) => this.accept(socket));
      this.server = server;
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(this.path, () => {
          server.removeAllListeners("error");
          server.on("error", () => undefined);
          if (process.platform !== "win32") {
            try {
              // The pipe is same-user IPC: keep the socket owner-only even
              // under a permissive umask, and keep its private directory tight.
              chmodSync(this.path, 0o600);
              if (this.endpoint.directory !== undefined) {
                chmodSync(this.endpoint.directory, 0o700);
              }
            } catch {
              // Filesystems without POSIX modes (or a racing reader) keep
              // the existing directory mode; connectivity still works.
            }
          }
          resolve();
        });
      });
    })();
    try {
      await this.started;
    } catch (error) {
      this.server = undefined;
      this.options.onDisabled?.(
        `host-tools bridge could not listen on ${this.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private accept(socket: Socket): void {
    if (this.sockets.size >= this.maxConnections) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let bufferedBytes = 0;
    let bound: BoundSocket | undefined;
    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

    const overflow = (): void => {
      buffer = "";
      bufferedBytes = 0;
      socket.destroy();
    };
    const dropHandshakeTimer = (): void => {
      if (handshakeTimer !== undefined) {
        clearTimeout(handshakeTimer);
        handshakeTimer = undefined;
      }
    };

    handshakeTimer = setTimeout(() => {
      handshakeTimer = undefined;
      if (bound === undefined) socket.destroy();
    }, this.handshakeTimeoutMs);
    handshakeTimer.unref?.();

    socket.once("close", () => {
      dropHandshakeTimer();
      buffer = "";
      bufferedBytes = 0;
      this.sockets.delete(socket);
      // Ownership-aware cleanup: a replaced older connection must not delete
      // the newer binding for this session or report the session closed.
      if (bound !== undefined && this.bound.get(bound.sessionID) === bound) {
        this.bound.delete(bound.sessionID);
        try {
          this.handlers.onClose(bound.sessionID);
        } catch {
          // Registry teardown settles parks itself.
        }
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      if (socket.destroyed) return;
      let remainder = chunk;
      while (remainder.length > 0) {
        const newline = remainder.indexOf("\n");
        if (newline === -1) {
          const bytes = Buffer.byteLength(remainder, "utf8");
          if (bufferedBytes + bytes > this.maxBufferedBytes) {
            overflow();
            return;
          }
          buffer += remainder;
          bufferedBytes += bytes;
          break;
        }
        const piece = remainder.slice(0, newline);
        remainder = remainder.slice(newline + 1);
        const pieceBytes = Buffer.byteLength(piece, "utf8");
        if (bufferedBytes + pieceBytes > this.maxFrameBytes) {
          overflow();
          return;
        }
        const line = (buffer + piece).trim();
        buffer = "";
        bufferedBytes = 0;
        if (line.length === 0) continue;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (bound === undefined) {
          if (frame["kind"] !== "hello") continue;
          const session = frame["session"];
          const token = frame["token"];
          if (
            typeof session !== "string" ||
            typeof token !== "string" ||
            !this.presents(token, session)
          ) {
            socket.destroy();
            return;
          }
          dropHandshakeTimer();
          const transport: BridgeTransport = {
            id: socket,
            reply: (rpcId, result) => this.reply(session, rpcId, result),
            tools: (list) => this.sendTools(session, list),
          };
          const binding: BoundSocket = { sessionID: session, socket, transport };
          const previous = this.bound.get(session);
          this.bound.set(session, binding);
          bound = binding;
          if (previous !== undefined) {
            // A newer valid hello takes over the session binding (reconnect)
            // and closes the stale socket; its ownership-checked close skips
            // cleanup for this replacement.
            previous.socket.destroy();
          }
          try {
            this.handlers.onHello(session, transport);
          } catch {
            // Hello handling must never kill the transport.
          }
          continue;
        }
        if (frame["kind"] === "call" && typeof frame["rpcId"] === "string" && typeof frame["tool"] === "string") {
          this.handlers.onCall(bound.sessionID, frame["rpcId"], frame["tool"], frame["input"]);
        } else if (frame["kind"] === "cancel" && typeof frame["rpcId"] === "string") {
          this.handlers.onCancel(bound.sessionID, frame["rpcId"]);
        }
      }
    });
  }

  async stop(): Promise<void> {
    // Report every active binding closed once before clearing ownership; the
    // socket close handlers then see the ownership mismatch and skip cleanup.
    for (const binding of [...this.bound.values()]) {
      this.bound.delete(binding.sessionID);
      try {
        this.handlers.onClose(binding.sessionID);
      } catch {
        // Registry teardown settles parks itself.
      }
    }
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.bound.clear();
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    if (process.platform !== "win32") {
      try {
        rmSync(this.path, { force: true });
      } catch {
        // Left socket file is swept by the next generation.
      }
      if (this.endpoint.directory !== undefined) {
        try {
          rmSync(this.endpoint.directory, { recursive: true, force: true });
        } catch {
          // As above.
        }
      }
    }
  }
}
