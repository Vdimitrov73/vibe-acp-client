/**
 * `LanguageModelV3` backed by one ephemeral vibe-acp session per call:
 * create the facade agent for the request's working directory, open a
 * session, select this model (and the requested thinking variant), run the
 * flattened prompt as one task, stream its text deltas back, then dispose.
 *
 * Vibe keeps its own agent loop and tools; OpenCode sees one text response
 * per call plus permission asserts relayed through the bridge. Thought text
 * is never forwarded. A placeholder model id (runtime unavailable) answers
 * with the fix-it text and spawns nothing.
 */

import { performance } from "node:perf_hooks";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import {
  ConfigOptionRejectedError,
  createVibeAgent,
  type ConfigOption,
  type PromptResult,
  type SessionUpdateEvent,
  type VibeAgent,
  type VibeCoreOptions,
} from "vibe-acp-client/vibe";
import {
  NOT_INSTALLED_MODEL,
  NOT_INSTALLED_TEXT,
  OUTDATED_MODEL,
  OUTDATED_TEXT,
} from "./discovery.js";
import {
  createPermissionBridge,
  type PermissionAssertSource,
} from "./permission-bridge.js";
import { MAX_IMAGES_PER_PROMPT, type AttachmentStore } from "./attachments.js";
import {
  ALLOWANCE_UNKNOWN_NOTICE,
  allowanceRefusal,
  allowanceUnknown,
  readBalance,
} from "./billing.js";
import { resolveInstructionSources } from "./instructions.js";
import { GENERATION_HEADER, resolveGeneration } from "./router.js";
import {
  extractUserMessages,
  promptToTask,
  thinkingOf,
  thinkingOptionId,
} from "./prompt.js";
import { TurnConverter } from "./stream.js";
import { resolveThinking } from "./thinking.js";
import { UsageTracker } from "./usage.js";
import { PROVIDER_ID } from "./publish.js";
import type { SessionRegistry } from "./sessions.js";
import type { Semaphore } from "./semaphore.js";
import {
  classifySessionUpdate,
  isNonEmptyTextUpdate,
  type PerfEventCategory,
  type PerfTurnOutcome,
  type TurnTraceSink,
} from "./turn-trace.js";

/** Header the plugin's model.request hook stamps with the session directory. */
export const CWD_HEADER = "x-vibe-agent-cwd";
const AGENT_HEADER = "x-vibe-agent-agent";
const SESSION_HEADER = "x-opencode-session-id";
const TEXT_ID = "vibe-text";

const PLACEHOLDER_TEXT: Readonly<Record<string, string>> = {
  [NOT_INSTALLED_MODEL]: NOT_INSTALLED_TEXT,
  [OUTDATED_MODEL]: OUTDATED_TEXT,
};

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
  }
}

function liveThinkingOption(
  configOptions: readonly ConfigOption[] | null | undefined,
): ConfigOption | undefined {
  return (
    configOptions?.find((option) => option.category === "thought_level") ??
    configOptions?.find((option) => option.id === "thinking")
  );
}

export interface VibeModelDeps {
  readonly semaphore: Semaphore;
  /** OpenCode permission surface; absent denies every mapped request. */
  readonly permission?: PermissionAssertSource;
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  /** Spawn + initialize budget forwarded to the facade config (default 45 s there). */
  readonly startupTimeoutMs?: number;
  /** Prompt inactivity window forwarded to the facade config (default 300 s there). */
  readonly promptIdleTimeoutMs?: number;
  readonly executablePath?: string;
  readonly agentArgs?: readonly string[];
  /** Registers the agent with the plugin exit reap; returns its untrack closure. */
  readonly trackAgent?: (agent: VibeAgent) => () => void;
  /** Flattened-task char cap for a model id (from its published context). */
  readonly taskCharsForModel?: (modelId: string) => number | undefined;
  /**
   * Persistent-session registry (Tier 2): when present and the request
   * carries an OpenCode session id, turns run on the reused Vibe session
   * with incremental delivery instead of an ephemeral flattened prompt.
   */
  readonly sessions?: SessionRegistry;
  /** Content-addressed image store for ephemeral calls (R13). */
  readonly attachments?: AttachmentStore;
  /** Catalogue vision per model id; false forbids image blocks. */
  readonly visionForModel?: (modelId: string) => boolean | undefined;
  /** ACP form elicitation handler (R14), when the host surface is proven. */
  readonly elicitation?: (
    request: unknown,
    ctx: { readonly sessionID: string; readonly signal: AbortSignal },
  ) => Promise<unknown>;
  /** Billing readers for the ephemeral gate (F7); absent disables it. */
  readonly readIdentity?: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  readonly readAccount?: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  readonly allowPayg?: boolean;
  /** Env overrides forwarded to the facade child. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Visible provider notices (thinking clamp/pin fallbacks). */
  readonly onNotice?: (level: "info" | "warning" | "error", message: string) => void;
  /** Optional turn/perf trace sink (disabled by default). */
  readonly trace?: TurnTraceSink;
}

export class VibeLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = PROVIDER_ID;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  readonly modelId: string;
  private readonly deps: VibeModelDeps;

  constructor(modelId: string, deps: VibeModelDeps) {
    this.modelId = modelId;
    this.deps = deps;
  }

  async doGenerate(options: LanguageModelV3CallOptions) {
    const placeholder = PLACEHOLDER_TEXT[this.modelId];
    if (placeholder !== undefined) {
      return {
        content: [{ type: "text" as const, text: placeholder }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage: emptyUsage(),
        warnings: [],
      };
    }
    const run = await this.execute(options, null, options.abortSignal);
    return {
      content:
        run.content.length > 0
          ? [...run.content]
          : [{ type: "text" as const, text: run.text }],
      finishReason: run.finishReason,
      usage: run.usage,
      warnings: [],
    };
  }

  async doStream(options: LanguageModelV3CallOptions) {
    const placeholder = PLACEHOLDER_TEXT[this.modelId];
    if (placeholder !== undefined) {
      return { stream: placeholderStream(placeholder) };
    }
    const abort = new AbortController();
    const onExternalAbort = (): void => abort.abort();
    options.abortSignal?.addEventListener("abort", onExternalAbort, { once: true });
    if (options.abortSignal?.aborted === true) abort.abort();
    let cancelled = false;
    let task: Promise<void> = Promise.resolve();
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        const enqueue = (part: LanguageModelV3StreamPart): void => {
          if (cancelled) return;
          try {
            controller.enqueue(part);
          } catch {
            // Reader went away mid-turn; the task itself is aborted via cancel.
          }
        };
        enqueue({ type: "stream-start", warnings: [] });
        task = this.execute(options, enqueue, abort.signal)
          .then(({ finishReason, usage }) => {
            enqueue({ type: "finish", finishReason, usage });
          })
          .catch((error: unknown) => {
            enqueue({ type: "error", error });
            enqueue({
              type: "finish",
              finishReason: { unified: "error", raw: "error" },
              usage: emptyUsage(),
            });
          })
          .finally(() => {
            options.abortSignal?.removeEventListener("abort", onExternalAbort);
            if (!cancelled) {
              try {
                controller.close();
              } catch {
                // Already closed by the reader.
              }
            }
          });
      },
      cancel: () => {
        cancelled = true;
        abort.abort();
        return task;
      },
    });
    return { stream };
  }

  private async execute(
    options: LanguageModelV3CallOptions,
    onPart: ((part: LanguageModelV3StreamPart) => void) | null,
    signal: AbortSignal | undefined,
  ): Promise<{
    readonly text: string;
    readonly content: readonly import("@ai-sdk/provider").LanguageModelV3Content[];
    readonly finishReason: LanguageModelV3FinishReason;
    readonly usage: LanguageModelV3Usage;
  }> {
    const createAgent = this.deps.createAgent ?? createVibeAgent;
    const headers = options.headers ?? {};
    const cwd = headers[CWD_HEADER] ?? process.cwd();
    const perfEnabled = this.deps.trace?.perfEnabled === true;
    const startedAt = perfEnabled ? performance.now() : 0;
    const release = await this.deps.semaphore.acquire(signal);
    const semaphoreWaitMs = perfEnabled ? performance.now() - startedAt : 0;
    let agent: VibeAgent | null = null;
    let untrack: (() => void) | null = null;
    let ephemeralTracked = false;
    let ephemeralOutcome: PerfTurnOutcome = "failed";
    let childSpawnInitMs = 0;
    let sessionOpenMs = 0;
    let sessionOpened = false;
    let modelWrites = 0;
    let thinkingWrites = 0;
    let configWriteMs = 0;
    let allowanceCheckCount = 0;
    let allowanceCheckMs = 0;
    let promptDispatchedAt: number | null = null;
    let promptDispatchToFirstEventMs: number | null = null;
    let firstEventCategory: PerfEventCategory = "none";
    let promptDispatchToFirstTextMs: number | null = null;
    let firstTextToForwardMs: number | null = null;
    let promptDispatchToDoneMs: number | null = null;
    try {
      throwIfAborted(signal);
      const sessionID = headers[SESSION_HEADER];
      const generation = headers[GENERATION_HEADER];
      let routedSessions = this.deps.sessions;
      if (generation !== undefined) {
        routedSessions = resolveGeneration(generation);
        if (routedSessions === undefined) {
          // A reload replaced this generation: nothing was sent anywhere.
          throw new Error(
            "vibe-agent: this request arrived for a plugin generation that is no longer serving. Nothing was sent to Vibe; reload the location or restart OpenCode.",
          );
        }
      }
      if (routedSessions !== undefined && sessionID !== undefined) {
        const res = await routedSessions.run({
          sessionID,
          cwd,
          modelId: this.modelId,
          thinking: thinkingOf(options.providerOptions),
          prompt: options.prompt,
          ...(signal === undefined ? {} : { signal }),
          ...(headers[AGENT_HEADER] === undefined
            ? {}
            : { agentName: headers[AGENT_HEADER] }),
          ...(onPart === null ? {} : { onPart }),
          tools: toolSpecs(options.tools),
          wakes: wakesOf(options.providerOptions),
          maxTaskChars: this.deps.taskCharsForModel?.(this.modelId),
          ...(perfEnabled ? { perf: { startedAt, semaphoreWaitMs } } : {}),
        });
        return {
          text: res.text,
          content: res.content,
          finishReason:
            res.parked === true
              ? { unified: "tool-calls" as const, raw: "tool_calls" }
              : toFinishReason(res.stopReason),
          usage: res.usage,
        };
      }
      ephemeralTracked = perfEnabled;
      const permissionHandler =
        this.deps.permission === undefined
          ? undefined
          : createPermissionBridge({
              assert: (input) => this.deps.permission?.permission.assert(input) ?? Promise.reject(new Error("permission surface unavailable")),
              context: {
                sessionID: headers[SESSION_HEADER] ?? "unknown",
                cwd,
                ...(headers[AGENT_HEADER] === undefined
                  ? {}
                  : { agent: headers[AGENT_HEADER] }),
              },
              signal: signal ?? new AbortController().signal,
            });
      const converter = new TurnConverter();
      const tracker = new UsageTracker({ input: 0, cached: 0, output: 0 });
      const spawnStart = perfEnabled ? performance.now() : 0;
      agent = await createAgent({
        projectDir: cwd,
        // No client fs/terminal in plugin mode: Vibe keeps its native tools,
        // so every operation is an ACP permission request OpenCode decides.
        // Elicitation is advertised only when the handler is wired (the
        // host form surface was proven at plugin activation).
        handlers: {
          fs: false,
          terminal: false,
          ...(this.deps.elicitation === undefined
            ? {}
            : {
                elicitationCreate: (request: unknown) =>
                  this.deps.elicitation?.(request, {
                    sessionID: headers[SESSION_HEADER] ?? "unknown",
                    signal: signal ?? new AbortController().signal,
                  }) as never,
              }),
        },
        ...(permissionHandler === undefined ? {} : { permissionHandler }),
        onEvent: (event: SessionUpdateEvent) => {
          let firstTextAt: number | null = null;
          if (perfEnabled && promptDispatchedAt !== null) {
            const now = performance.now();
            if (promptDispatchToFirstEventMs === null) {
              promptDispatchToFirstEventMs = now - promptDispatchedAt;
              firstEventCategory = classifySessionUpdate(event);
            }
            if (promptDispatchToFirstTextMs === null && isNonEmptyTextUpdate(event)) {
              promptDispatchToFirstTextMs = now - promptDispatchedAt;
              firstTextAt = now;
            }
          }
          tracker.observe(event);
          for (const part of converter.handle(event)) {
            onPart?.(part);
            if (
              firstTextAt !== null &&
              firstTextToForwardMs === null &&
              onPart !== null &&
              part.type === "text-delta" &&
              part.delta.length > 0
            ) {
              firstTextToForwardMs = performance.now() - firstTextAt;
            }
          }
        },
        ...(this.deps.env === undefined ? {} : { env: this.deps.env }),
        ...(this.deps.executablePath === undefined
          ? {}
          : { executablePath: this.deps.executablePath }),
        ...(this.deps.agentArgs === undefined ? {} : { args: [...this.deps.agentArgs] }),
        ...(this.deps.startupTimeoutMs === undefined && this.deps.promptIdleTimeoutMs === undefined
          ? {}
          : {
              config: {
                ...(this.deps.startupTimeoutMs === undefined
                  ? {}
                  : { startupTimeoutMs: this.deps.startupTimeoutMs }),
                ...(this.deps.promptIdleTimeoutMs === undefined
                  ? {}
                  : { promptIdleTimeoutMs: this.deps.promptIdleTimeoutMs }),
              },
            }),
      });
      if (perfEnabled) childSpawnInitMs = performance.now() - spawnStart;
      untrack = this.deps.trackAgent?.(agent) ?? null;
      const openStart = perfEnabled ? performance.now() : 0;
      const handle = await agent.createSession();
      if (perfEnabled) {
        sessionOpenMs = performance.now() - openStart;
        sessionOpened = true;
      }
      const configStart = perfEnabled ? performance.now() : 0;
      modelWrites += 1;
      await agent.setModel(this.modelId);
      const thinking = thinkingOf(options.providerOptions);
      const configOptions = agent.session.active?.configOptions;
      const thinkingOption = liveThinkingOption(configOptions);
      const levels =
        thinkingOption?.options?.map((choice) => choice.value) ?? [];
      const defaultLevel =
        typeof thinkingOption?.value === "string"
          ? thinkingOption.value
          : undefined;
      const resolution = resolveThinking(thinking, levels, defaultLevel);
      if (resolution.level === null) {
        if (thinking !== null && thinking !== "off") {
          this.deps.onNotice?.(
            "warning",
            `thinking level "${thinking}" is not available for model "${this.modelId}"; no thinking option was sent`,
          );
        }
      } else {
        if (resolution.clamped) {
          this.deps.onNotice?.(
            "warning",
            `thinking level "${String(resolution.requested)}" is not advertised for model "${this.modelId}"; using "${resolution.level}"`,
          );
        }
        const optionId = thinkingOption?.id ?? thinkingOptionId(configOptions);
        try {
          thinkingWrites += 1;
          await agent.setConfigOption(optionId, resolution.level);
        } catch (error) {
          if (
            !(error instanceof ConfigOptionRejectedError) ||
            error.configId !== optionId ||
            error.value !== resolution.level
          ) {
            throw error;
          }
          this.deps.onNotice?.(
            "warning",
            `thinking level "${resolution.level}" for model "${this.modelId}" was rejected by vibe-acp; continuing without applying it (Vibe may pin thinking in shared configuration)`,
          );
        }
      }
      if (perfEnabled) configWriteMs = performance.now() - configStart;
      throwIfAborted(signal);
      // Ephemeral calls pass the same billing gate as persistent ones
      // (F7): fail closed before dispatch on an unspendable allowance.
      if (this.deps.readIdentity !== undefined && this.deps.readAccount !== undefined) {
        const allowanceStart = perfEnabled ? performance.now() : 0;
        allowanceCheckCount += 1;
        const balance = await readBalance(
          { readIdentity: this.deps.readIdentity, readAccount: this.deps.readAccount },
          agent,
          handle.sessionId,
        );
        if (perfEnabled) allowanceCheckMs = performance.now() - allowanceStart;
        const refusal = allowanceRefusal(balance, this.deps.allowPayg === true);
        if (refusal !== null) {
          ephemeralOutcome = "refused";
          throw new Error(refusal);
        }
        if (allowanceUnknown(balance)) {
          this.deps.onNotice?.("warning", ALLOWANCE_UNKNOWN_NOTICE);
        }
      }
      const maxTaskChars = this.deps.taskCharsForModel?.(this.modelId);
      const sources = resolveInstructionSources(cwd, handle.workspaceTrust);
      tracker.beginTurn();
      const text = promptToTask(options.prompt, maxTaskChars, sources);
      const runtimeImage =
        (agent.ledger.raw as { agentCapabilities?: { promptCapabilities?: { image?: unknown } } })
          .agentCapabilities?.promptCapabilities?.image === true;
      const blocks: import("vibe-acp-client/vibe").PromptBlock[] = [
        { type: "text", text },
      ];
      if (
        runtimeImage &&
        this.deps.visionForModel?.(this.modelId) !== false &&
        this.deps.attachments !== undefined
      ) {
        const store = this.deps.attachments;
        let forwarded = 0;
        for (const message of extractUserMessages(options.prompt)) {
          for (const image of message.images) {
            if (forwarded >= MAX_IMAGES_PER_PROMPT) break;
            const ref = store.put(image.bytes, image.mediaType);
            const bytes = store.get(ref);
            if (bytes === null) {
              throw new Error(
                `vibe-agent: stored image attachment ${ref.sha256.slice(0, 12)} is missing or corrupted; refusing to send.`,
              );
            }
            blocks.push({
              type: "image",
              data: bytes.toString("base64"),
              mimeType: ref.mediaType,
            });
            forwarded += 1;
          }
        }
      }
      if (perfEnabled) promptDispatchedAt = performance.now();
      const result: PromptResult = await agent.runTask(blocks, {
        ...(signal === undefined ? {} : { signal }),
      });
      if (perfEnabled && promptDispatchedAt !== null) {
        promptDispatchToDoneMs = performance.now() - promptDispatchedAt;
      }
      for (const part of converter.finishParts()) onPart?.(part);
      ephemeralOutcome = "ok";
      return {
        text: converter.text,
        content: converter.content,
        finishReason: toFinishReason(result.stopReason),
        usage: tracker.settle(result.usage),
      };
    } catch (error) {
      if (
        ephemeralOutcome !== "refused" &&
        (signal?.aborted === true || (error instanceof Error && error.name === "AbortError"))
      ) {
        ephemeralOutcome = "aborted";
      }
      if (perfEnabled && promptDispatchedAt !== null && promptDispatchToDoneMs === null) {
        promptDispatchToDoneMs = performance.now() - promptDispatchedAt;
      }
      throw error;
    } finally {
      if (agent !== null) {
        try {
          await agent.dispose();
        } catch {
          // The facade teardown is bounded; nothing else can be done here.
        }
      }
      untrack?.();
      release();
      if (ephemeralTracked) {
        this.deps.trace?.recordPerf?.({
          kind: "turn",
          path: "ephemeral",
          reason: "ephemeral",
          outcome: ephemeralOutcome,
          spareState: "not_needed",
          replacementSpareTriggered: false,
          sessionOpenKind: sessionOpened ? "create" : "none",
          semaphoreWaitMs,
          queueWaitMs: 0,
          storeLoadMs: 0,
          childSpawnInitMs,
          sessionOpenMs,
          agentResetWrites: 0,
          modelWrites,
          thinkingWrites,
          configWriteMs,
          allowanceCheckCount,
          allowanceCheckMs,
          preDispatchPersistMs: 0,
          promptDispatchToFirstEventMs,
          firstEventCategory,
          promptDispatchToFirstTextMs,
          firstTextToForwardMs,
          promptDispatchToDoneMs,
          postSettlePersistMs: 0,
          totalMs: performance.now() - startedAt,
        });
      }
    }
  }
}

/** Host function tools as bridge specs; provider-defined tools are skipped. */
export function toolSpecs(
  tools: LanguageModelV3CallOptions["tools"],
): import("./bridge.js").BridgeTool[] {
  if (tools === undefined) return [];
  const out: import("./bridge.js").BridgeTool[] = [];
  // AI SDK v3 passes an array of {type:"function", name, ...} tools.
  const entries: Array<readonly [string, unknown]> = Array.isArray(tools)
    ? tools.map((tool) => {
        const record = tool as unknown as Record<string, unknown>;
        return [typeof record["name"] === "string" ? record["name"] : "", tool] as const;
      })
    : Object.entries(tools);
  for (const [name, tool] of entries) {
    const record = tool as unknown as Record<string, unknown>;
    if (record["type"] !== "function" || name.length === 0) continue;
    out.push({
      name,
      ...(typeof record["description"] === "string"
        ? { description: record["description"] }
        : {}),
      ...(record["inputSchema"] === undefined ? {} : { inputSchema: record["inputSchema"] }),
    });
  }
  return out;
}

/** Background-result notification ids the context hook published (R15). */
export function wakesOf(
  providerOptions: LanguageModelV3CallOptions["providerOptions"],
): readonly string[] {
  const value = providerOptions?.["vibe-agent"];
  if (typeof value !== "object" || value === null) return [];
  const wakes = (value as Record<string, unknown>)["wakes"];
  const record = typeof wakes === "object" && wakes !== null ? (wakes as Record<string, unknown>) : undefined;
  const list = record?.["notifications"];
  return Array.isArray(list)
    ? list.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

export function toFinishReason(stopReason: string): LanguageModelV3FinishReason {
  switch (stopReason) {
    // Deliberate turn ends are ordinary stops for the host: OpenCode reports
    // `other` as a provider failure, and a refusal or a user cancel is not one.
    case "end_turn":
    case "cancelled":
    case "refusal":
    case "max_turn_requests":
      return { unified: "stop", raw: stopReason };
    case "max_tokens":
      return { unified: "length", raw: stopReason };
    default:
      return { unified: "other", raw: stopReason };
  }
}

export function toUsage(usage: PromptResult["usage"]): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: usage?.inputTokens,
      noCache: usage?.inputTokens,
      cacheRead: undefined,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: usage?.outputTokens,
      text: usage?.outputTokens,
      reasoning: undefined,
    },
    ...(usage === undefined
      ? {}
      : {
          raw: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            totalTokens: usage.totalTokens,
          },
        }),
  };
}

function emptyUsage(): LanguageModelV3Usage {
  return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined, reasoning: undefined },
  };
}

function placeholderStream(text: string): ReadableStream<LanguageModelV3StreamPart> {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start: (controller) => {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: TEXT_ID });
      controller.enqueue({ type: "text-delta", id: TEXT_ID, delta: text });
      controller.enqueue({ type: "text-end", id: TEXT_ID });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: emptyUsage(),
      });
      controller.close();
    },
  });
}
