/**
 * Reusable ACP core facade (consumers: the diagnostic CLI, the OpenCode
 * provider plugin, and other ACP consumers over `vibe-acp-client/vibe`).
 *
 * Contract: the provider-plugin architecture record, section 3 (archived at tag
 * `archive/process-docs-pre-v0.2.0`).
 * This module only composes the existing modules (core, logging, config,
 * process, acp, session, state, permissions); it never forks ACP logic and
 * imports nothing from src/cli. That invariant is enforced by
 * tests/unit/vibe-imports.test.ts, which is the only automated enforcement
 * (the ESLint config carries mandate rules only, no import-direction rules).
 *
 * Ownership: one facade instance owns one process manager, ACP client, session
 * manager, state store and permission manager. Session creation is explicit via
 * `createSession()`; per-invocation cleanup is `dispose()`, which is idempotent
 * and safe after a connection loss.
 */

import { resolve } from "node:path";
import type {
  CapabilityLedger,
  DisconnectEvent,
  SessionUpdateEvent,
} from "../acp/index.js";
import { AcpClient, CLIENT_NAME, type AcpClientHandlers } from "../acp/index.js";
import type { AppConfig } from "../core/config.js";
import {
  DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STARTUP_TIMEOUT_MS,
} from "../core/config.js";
import {
  AppError,
  ElicitationRefusedConnectionEndedError,
  StartupTimeoutError,
} from "../core/errors.js";
import { PACKAGE_VERSION } from "../core/version.js";
import type { ConfigOption } from "../core/types.js";
import type { Logger } from "../core/logging.js";
import type { PendingPermission } from "../core/permissions.js";
import type { Unsubscribe } from "../core/types.js";
import { NULL_LOGGER } from "../logging/index.js";
import { PermissionManager, pickAutoAllowOption } from "../permissions/index.js";
import { ProcessManager, type ManagedProcessHandle } from "../process/index.js";
import {
  SessionManager,
  type PromptBlock,
  type PromptResult,
  type SessionHandle,
} from "../session/index.js";
import { createStateStore, type StateStore } from "../state/index.js";

export type { PendingPermission } from "../core/permissions.js";
export type { CapabilityLedger, DisconnectEvent, SessionUpdateEvent } from "../acp/index.js";
export type {
  McpServerEntry,
  PromptBlock,
  PromptResult,
  SessionHandle,
  WorkspaceTrust,
} from "../session/index.js";
export { MAX_MODEL_ALIAS_CHARS, ConfigOptionRejectedError } from "../session/index.js";
export { DEFAULT_STARTUP_TIMEOUT_MS };
// Executable discovery, re-exported so consumers can resolve auxiliary
// binaries (the provider's bridge `node`, N5) with the same PATH +
// known-location logic instead of open-coding their own.
export { discoverExecutable, resolveExecutable, vibeHomeDir } from "../process/index.js";
export type { DiscoveryDeps } from "../process/index.js";
export type { DiscoveryProbe, DiscoveryResult, Platform } from "../core/process.js";
export type { ConfigOption, ConfigOptionChoice } from "../core/types.js";
export type { Unsubscribe } from "../core/types.js";
export interface VibeCoreOptions {
  /** Project directory; realpath-resolved by SessionManager.newSession. */
  readonly projectDir: string;
  /** Omitted means the existing discovery chain (config -> PATH -> known). */
  readonly executablePath?: string;
  /** Literal agent argv (spawned as an array with `shell: false`). */
  readonly args?: readonly string[];
  /** Explicit env overrides on top of the process/env.ts allowlist. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly logger?: Logger;
  readonly config?: Partial<
    Pick<
      AppConfig,
      "startupTimeoutMs" | "requestTimeoutMs" | "promptIdleTimeoutMs" | "permissionPolicy"
    >
  >;
  /** How long an unanswered permission request waits before it is denied. */
  readonly permissionTimeoutMs?: number;
  /** How long session/cancel waits for the agent before settling locally. */
  readonly cancelTimeoutMs?: number;
  /**
   * Injected permission decision callback. `allow_once` resolves the request's
   * dynamically classified single-use allow option (permissions/policy.ts:
   * classifyOption(optionId) === "allow" && kind !== "allow_always"); a missing
   * one-time option, `deny`, a handler error or a timeout answers `cancelled`,
   * which the agent reads as deny. Without a handler the manager keeps its
   * fail-closed/interactive behavior and the consumer answers through
   * `agent.permissions`.
   */
  readonly permissionHandler?: (
    request: PendingPermission,
  ) => Promise<{ readonly kind: "allow_once" } | { readonly kind: "deny" }>;
  readonly onEvent?: (event: SessionUpdateEvent) => void;
  /**
   * ACP client handler overrides handed to `AcpClient`. Passing
   * `{ fs: false, terminal: false }` advertises neither client capability,
   * so the agent keeps its native tools (provider consumers do this so every
   * operation flows through host permission asserts). Omitted keeps the
   * CLI defaults: jail-guarded fs/terminal handlers for the project root.
   */
  readonly handlers?: AcpClientHandlers;
  readonly onDisconnect?: (event: DisconnectEvent) => void;
}

export interface VibeAgent {
  readonly projectDir: string;
  readonly executablePath: string;
  readonly pid: number;
  readonly ledger: CapabilityLedger;
  /** Underlying handles, exposed so consumers keep their own wiring. */
  readonly client: AcpClient;
  readonly session: SessionManager;
  readonly permissions: PermissionManager;
  readonly store: StateStore;
  readonly processManager: ProcessManager;
  /**
   * ACP session/new for the project directory; one session per client.
   * `mcpServers` are declared verbatim for the agent to spawn (the
   * host-tools bridge passes its per-generation MCP server here).
   */
  createSession(options?: {
    readonly mcpServers?: readonly import("../session/index.js").McpServerEntry[];
  }): Promise<SessionHandle>;
  /** session/fork at a message boundary (capability-gated in the manager). */
  fork(
    sessionId: string,
    messageId: string,
    options?: {
      readonly mcpServers?: readonly import("../session/index.js").McpServerEntry[];
    },
  ): Promise<SessionHandle>;
  /** Vibe `_rewind/to` extension with `restoreFiles: false` (host owns the tree). */
  rewindTo(sessionId: string, messageId: string): Promise<void>;
  /**
   * Selects the model for the active session (session/set_config_option,
   * config id "model"), validated against the aliases advertised at
   * session/new and confirmed by the agent's response. Call after
   * createSession() and before runTask(); throws SessionError (or
   * PromptInFlightError mid-turn) without sending any prompt.
   */
  setModel(model: string): Promise<ConfigOption>;
  /**
   * Sets any advertised `select` config option (e.g. "thinking") for the
   * active session, with the same advertised-value validation and response
   * confirmation as setModel. Call after createSession(), before runTask().
   */
  setConfigOption(configId: string, value: string): Promise<ConfigOption>;
  /**
   * One task = one prompt. Aborting `opts.signal` cancels the turn
   * (session/cancel plus deny-all pending permissions) and the d18b70b
   * turn-closed gate drops the agent's trailing notifications.
   */
  runTask(
    prompt: string | readonly PromptBlock[],
    opts?: { readonly signal?: AbortSignal },
  ): Promise<PromptResult>;
  /** session/cancel + cancelAllPending("session-cancel"). */
  cancel(): void;
  /** Gated session/close (when advertised) plus client close. */
  close(): Promise<void>;
  /** Idempotent full teardown, safe after a connection loss. */
  dispose(): Promise<void>;
}

/** Bounded teardown ladder timings for facade-owned child processes. */
const SHUTDOWN_OPTIONS = {
  stdinEndWaitMs: 1_000,
  termWaitMs: 1_000,
  killWaitMs: 500,
  postExitDrainMs: 150,
} as const;

const DEFAULT_CLIENT_INFO = { name: CLIENT_NAME, version: PACKAGE_VERSION } as const;

export async function createVibeAgent(
  options: VibeCoreOptions,
): Promise<VibeAgent> {
  const logger = options.logger ?? NULL_LOGGER;
  const startupTimeoutMs =
    options.config?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const requestTimeoutMs =
    options.config?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const promptIdleTimeoutMs =
    options.config?.promptIdleTimeoutMs ?? DEFAULT_PROMPT_IDLE_TIMEOUT_MS;
  const projectDir = resolve(options.projectDir);

  const processManager = new ProcessManager({ logger, startupTimeoutMs });
  const store = createStateStore({ projectDir });
  const permissions = new PermissionManager({
    logger,
    ...(options.config?.permissionPolicy === undefined
      ? {}
      : { policy: { defaultMode: options.config.permissionPolicy } }),
    ...(options.permissionTimeoutMs === undefined
      ? {}
      : { timeoutMs: options.permissionTimeoutMs }),
  });

  let handle: ManagedProcessHandle | null = null;
  let client: AcpClient | null = null;
  let session: SessionManager | null = null;
  let disposePromise: Promise<void> | null = null;
  const cleanups: Unsubscribe[] = [];

  const cleanupAll = (): void => {
    for (const unsubscribe of cleanups.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // Teardown listeners are best effort.
      }
    }
  };

  const runDispose = async (reason: string): Promise<void> => {
    // A lost connection answers its pending requests as connection-lost; a
    // deliberate teardown answers them as shutdown.
    permissions.cancelAllPending(
      client?.status === "failed" ? "connection-lost" : "shutdown",
    );
    const activeSession = session;
    const activeClient = client;
    if (activeSession !== null) {
      try {
        await activeSession.shutdown();
      } catch (error) {
        logger.warn("session shutdown failed", { reason: messageOf(error) });
      }
    } else if (activeClient !== null) {
      try {
        await activeClient.close({ reason });
      } catch (error) {
        logger.warn("ACP close failed", { reason: messageOf(error) });
      }
    }
    cleanupAll();

    const activeHandle = handle;
    if (activeHandle !== null) {
      try {
        await processManager.shutdown(activeHandle, SHUTDOWN_OPTIONS);
      } catch (error) {
        logger.warn("process shutdown failed", { reason: messageOf(error) });
      }
      try {
        await activeHandle.waitForExit(2_000);
      } catch {
        activeHandle.kill("SIGKILL");
        processManager.killAllSync();
      }
      if (activeHandle.running) processManager.killAllSync();
    }
    store.setConnection("closed", reason);
  };

  const dispose = (reason: string): Promise<void> => {
    disposePromise ??= runDispose(reason);
    return disposePromise;
  };

  const requireSession = (): SessionManager => {
    if (session === null) {
      throw new AppError({
        code: "internal",
        message: "vibe agent has no session manager",
      });
    }
    return session;
  };

  const cancel = (): void => {
    if (session === null) return;
    // Close the turn first: trailing updates are then dropped, and the
    // permissions cancelled below are post-terminal informational noise.
    try {
      session.cancel();
    } catch (error) {
      logger.warn("cancel failed", { reason: messageOf(error) });
    }
  };

  const runTask = async (
    prompt: string | readonly PromptBlock[],
    opts: { readonly signal?: AbortSignal } = {},
  ): Promise<PromptResult> => {
    const signal = opts.signal;
    // Never send a prompt for an already-aborted task.
    signal?.throwIfAborted();
    const active = requireSession();
    const sessionId = active.getSessionId();
    const onAbort = (): void => {
      cancel();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const result = await active.promptContent(
        typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt,
      );
      return result;
    } catch (error) {
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Tool-call enrichment cached during this turn is only valid while the
      // turn is in flight; drop it at settlement so a reused id cannot inherit
      // stale fields.
      permissions.clearToolCalls(sessionId);
    }
  };

  const createSession = async (
    options: {
      readonly mcpServers?: readonly import("../session/index.js").McpServerEntry[];
    } = {},
  ): Promise<SessionHandle> => {
    const created = await requireSession().newSession(projectDir, options);
    return created;
  };

  const fork: VibeAgent["fork"] = async (sessionId, messageId, options = {}) => {
    const forked = await requireSession().fork(sessionId, messageId, options);
    return forked;
  };

  const rewindTo: VibeAgent["rewindTo"] = async (sessionId, messageId) => {
    await requireSession().rewindTo(sessionId, messageId);
  };

  const setModel = async (model: string): Promise<ConfigOption> =>
    requireSession().setModel(model);

  const setConfigOption = async (
    configId: string,
    value: string,
  ): Promise<ConfigOption> => requireSession().setConfigOption(configId, value);

  const close = async (): Promise<void> => {
    if (session === null) return;
    try {
      await session.shutdown();
    } finally {
      permissions.clearToolCalls();
    }
  };

  const answerPermission = (request: PendingPermission): void => {
    const handler = options.permissionHandler;
    if (handler === undefined) return;
    void (async (): Promise<void> => {
      let allowed = false;
      try {
        const decision = await handler(request);
        allowed = decision?.kind === "allow_once";
      } catch (error) {
        // A broken bridge fails closed; the agent receives a deny.
        logger.warn("permission handler failed; denying", {
          requestId: request.id,
          reason: messageOf(error),
        });
      }
      try {
        // pickAutoAllowOption is the locked reverse mapping: the first option
        // whose classifyOption() is "allow" with kind !== "allow_always", so a
        // session/permanent/always grant is never selected.
        const optionId = allowed ? pickAutoAllowOption(request.options) : null;
        permissions.answer(request.id, optionId ?? "cancelled");
      } catch (error) {
        // Already settled by cancelAllPending, the permission timeout or a
        // previous answer: the wire response is out, nothing left to do.
        logger.debug("permission answer skipped", {
          requestId: request.id,
          reason: messageOf(error),
        });
      }
    })();
  };

  try {
    store.setConnection("starting");
    const executablePath =
      options.executablePath === undefined
        ? await processManager.resolveExecutablePath()
        : await processManager.resolveExecutablePath({
            executablePath: options.executablePath,
          });
    const startupDeadline = Date.now() + startupTimeoutMs;

    const spawnAndStart = async (withElicitation: boolean) => {
      const remainingMs = startupDeadline - Date.now();
      if (remainingMs <= 0) {
        throw new StartupTimeoutError(
          `vibe-acp startup timed out after ${startupTimeoutMs}ms (spawn + initialize handshake)`,
        );
      }
      const starting: {
        spawned: ManagedProcessHandle | null;
        client: AcpClient | null;
      } = { spawned: null, client: null };
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const detail = starting.spawned?.stderrText(4_096) ?? "";
          reject(
            new StartupTimeoutError(
              `vibe-acp startup timed out after ${startupTimeoutMs}ms (spawn + initialize handshake)`,
              detail.length > 0 ? { detail } : {},
            ),
          );
        }, Math.max(1, remainingMs));
        timer.unref?.();
      });
      const work = (async () => {
        const handleSpawned = await processManager.spawnAgent({
          executable: executablePath,
          args: [...(options.args ?? [])],
          cwd: projectDir,
          env: options.env ?? {},
          startupTimeoutMs: remainingMs,
          label: CLIENT_NAME,
        });
        starting.spawned = handleSpawned;
        if (timedOut) {
          handleSpawned.kill("SIGKILL");
          throw new StartupTimeoutError(
            `vibe-acp startup timed out after ${startupTimeoutMs}ms (spawn + initialize handshake)`,
          );
        }
        const nextClient = new AcpClient({
          process: handleSpawned,
          clientInfo: options.clientInfo ?? DEFAULT_CLIENT_INFO,
          projectRoot: projectDir,
          ...(options.handlers === undefined
            ? {}
            : {
                handlers: withElicitation
                  ? options.handlers
                  : { ...options.handlers, elicitationCreate: undefined },
              }),
          logger,
          requestTimeoutMs,
          startupTimeoutMs: remainingMs,
        });
        starting.client = nextClient;
        handle = handleSpawned;
        client = nextClient;
        const startedLedger = await nextClient.start();
        return { handle: handleSpawned, client: nextClient, ledger: startedLedger };
      })();
      work.catch(() => undefined);
      try {
        return await Promise.race([work, timeout]);
      } catch (error) {
        if (error instanceof StartupTimeoutError) {
          try {
            await starting.client?.close({ reason: "startup-timeout" });
          } catch {
            // The connection may not have been established yet.
          }
          try {
            starting.spawned?.kill("SIGKILL");
          } catch {
            // Best effort; the outer dispose path runs the shutdown ladder.
          }
        }
        throw error;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    let started;
    try {
      started = await spawnAndStart(true);
    } catch (error) {
      // N7: the runtime refused elicitation AND ended the connection.
      // Replace the child only after its teardown is confirmed - never
      // spawn beside the refused process. One replacement only: a
      // second refusal propagates to the caller.
      if (!(error instanceof ElicitationRefusedConnectionEndedError)) throw error;
      // Assigned inside spawnAndStart above; the flow narrowing cannot
      // see closure assignments, hence the explicit casts.
      const refusedHandle = handle as unknown as ManagedProcessHandle | null;
      const refusedClient = client as unknown as AcpClient | null;
      try {
        await refusedClient?.close({ reason: "elicitation-refused-replace" });
      } catch {
        // The connection already ended; close is best-effort here.
      }
      let confirmed = false;
      if (refusedHandle !== null) {
        try {
          await processManager.shutdown(refusedHandle, SHUTDOWN_OPTIONS);
          await refusedHandle.waitForExit(2_000);
          confirmed = !refusedHandle.running;
        } catch {
          confirmed = false;
        }
      }
      if (!confirmed) {
        try {
          refusedHandle?.kill("SIGKILL");
          processManager.killAllSync();
        } catch {
          // Best effort: the refusal error is what propagates.
        }
        throw error;
      }
      logger.warn("replacing vibe-acp child after elicitation refusal ended its connection", {
        reason: messageOf(error),
      });
      started = await spawnAndStart(false);
    }
    handle = started.handle;
    client = started.client;
    const ledger = started.ledger;

    // Installed after start(): the last registration wins over the client's
    // fail-closed default, and no tool call can precede session creation.
    permissions.registerAsHandler(client);
    // Tool-call details stream before a permission request; caching them lets
    // a request that carries only the tool call id keep its tool name, kind
    // and raw input.
    cleanups.push(
      client.onUpdate((event) => {
        permissions.observeUpdate(event.sessionId, event.update);
      }),
    );
    store.setConnection("ready");

    const created = new SessionManager({
      client,
      store,
      logger,
      projectDir,
      promptIdleTimeoutMs,
      ...(options.cancelTimeoutMs === undefined
        ? {}
        : { cancelTimeoutMs: options.cancelTimeoutMs }),
    });
    session = created;

    cleanups.push(
      created.onCancel(() => {
        permissions.cancelAllPending("session-cancel");
      }),
    );
    cleanups.push(
      client.onUpdate((event) => {
        try {
          options.onEvent?.(event);
        } catch (error) {
          logger.error("onEvent handler failed", { reason: messageOf(error) });
        }
      }),
    );
    cleanups.push(
      client.onDisconnect((event) => {
        if (!event.intentional) {
          const detail = event.error?.message ?? "agent connection lost";
          store.setConnection("failed", detail);
          permissions.cancelAllPending("connection-lost");
          logger.warn("agent disconnected", { reason: detail });
        }
        try {
          options.onDisconnect?.(event);
        } catch (error) {
          logger.error("onDisconnect handler failed", {
            reason: messageOf(error),
          });
        }
      }),
    );
    if (options.permissionHandler !== undefined) {
      cleanups.push(
        permissions.subscribe((event) => {
          if (event.type === "request") answerPermission(event.request);
        }),
      );
    }

    return {
      projectDir,
      executablePath,
      pid: handle.pid,
      ledger,
      client,
      session: created,
      permissions,
      store,
      processManager,
      createSession,
      fork,
      rewindTo,
      setModel,
      setConfigOption,
      runTask,
      cancel,
      close,
      dispose: () => dispose("dispose"),
    };
  } catch (error) {
    store.setConnection("failed", messageOf(error));
    await dispose("startup-failed").catch(() => undefined);
    throw error;
  }
}

/** Plugin-safe global guard: one `exit` reap, no signal handlers, no exitCode. */
export { installReapOnlyGuard } from "../process/index.js";
export { SecretRedactor } from "../logging/redact.js";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
