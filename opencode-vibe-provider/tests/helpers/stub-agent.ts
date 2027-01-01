/**
 * In-memory VibeAgent stub for unit tests. Records every facade call the
 * provider makes and replays scripted text chunks through the captured
 * onEvent handler during runTask.
 */
import {
  ConfigOptionRejectedError,
  type SessionHandle,
  type VibeAgent,
  type VibeCoreOptions,
} from "vibe-acp-client/vibe";

export interface StubConfig {
  readonly version?: string;
  readonly image?: boolean;
  readonly models?: readonly string[];
  /** Thinking choices advertised after selecting each model. */
  readonly thinkingByModel?: Readonly<Record<string, readonly string[]>>;
  readonly chunks?: readonly string[];
  readonly stopReason?: string;
  readonly failSetModelFor?: ReadonlySet<string>;
  /** ConfigOptionRejectedError from setModel for these models. */
  readonly rejectSetModelFor?: ReadonlySet<string>;
  /** Limit matching setModel rejections; unset means every attempt rejects. */
  readonly rejectSetModelTimes?: number;
  readonly failRunTask?: boolean;
  /** The first runTask rejects with this; `afterEvents` sends eventsOnRun first. */
  readonly firstRunError?: { readonly error: unknown; readonly afterEvents?: boolean };
  /** Runs for every prompt after it is recorded; a rejection fails the prompt. */
  readonly onPrompt?: (text: string, signal?: AbortSignal) => Promise<void> | void;
  readonly failLoad?: boolean;
  /** Wire id of the thinking option (default "thinking"). */
  readonly thinkingOptionId?: string;
  /** ACP category advertised on the thinking option, when any. */
  readonly thinkingCategory?: string;
  /** When true, setConfigOption rejects with ConfigOptionRejectedError. */
  readonly failSetConfigOption?: boolean;
  /** Reject only the first N setConfigOption writes with ConfigOptionRejectedError. */
  readonly failSetConfigOptionTimes?: number;
  /** Reject thinking writes only while one of these models is active. */
  readonly failThinkingForModels?: ReadonlySet<string>;
  /** Hold thinking writes until calls.releaseSetConfigOption() (abort tests). */
  readonly holdSetConfigOption?: boolean;
  /** session_info_update title emitted at the start of every runTask. */
  readonly titleOnRun?: string;
  /** workspaceTrust reported on created/loaded session handles. */
  readonly workspaceTrust?: "trusted" | "session" | "untrusted";
  /** Raw session updates emitted at the start of every runTask, verbatim. */
  readonly eventsOnRun?: readonly Record<string, unknown>[];
  /** `_meta.thinking_levels` advertised per model choice (R8). */
  readonly thinkingLevelsByModel?: Readonly<Record<string, readonly string[]>>;
  /** First N runTask calls refuse with the stale-turn message. */
  readonly failStaleTimes?: number;
  /** Every runTask refuses pre-admission (-32602). */
  readonly failPreAdmission?: boolean;
  /** user_message_chunk texts replayed by session/load. */
  readonly replayUserTexts?: readonly string[];
  /** Billing fixtures (R12); defaults are a ready chat account at 10%. */
  readonly identity?: unknown;
  readonly account?: unknown;
  /** runTask waits for calls.releaseRunTask() (park/steer choreography). */
  readonly holdRunTask?: boolean;
  /** Hold the first N runTask calls (overrides holdRunTask's single hold). */
  readonly holdRunTaskTimes?: number;
  /** runTask waits for the request signal to abort, then rejects with it. */
  readonly failOnAbort?: boolean;
  /** Per-model snapshot-displayed (catalog default) thinking level (F11). */
  readonly defaultThinkingByModel?: Readonly<Record<string, string>>;
  /** Elicitation request issued through handlers during runTask (F1). */
  readonly elicitOnRun?: unknown;
  /** When set, sessions open under this pinned agent (F10); resetting the
   * agent option to "default" via setConfigOption unpins the snapshot. */
  readonly pinnedAgent?: string;
}

export interface StubCalls {
  readonly options: VibeCoreOptions[];
  readonly setModel: string[];
  readonly setConfigOption: Array<{ configId: string; value: string }>;
  readonly prompts: string[];
  readonly promptBlocks: unknown[][];
  readonly forks: string[];
  readonly elicitations: unknown[];
  readonly rewinds: string[];
  cancels: number;
  releaseRunTask: (() => void) | null;
  releaseSetConfigOption: (() => void) | null;
  rejectRunTask: ((reason?: unknown) => void) | null;
  readonly loads: string[];
  creates: number;
  disposed: number;
  readonly unknownListeners: Set<(event: { method: string; params: unknown }) => void>;
  fireUnknownNotification(method: string, params: unknown): void;
}

function modelOption(
  models: readonly string[],
  current: string,
  levelsByModel?: Readonly<Record<string, readonly string[]>>,
) {
  return {
    id: "model",
    name: "Model",
    type: "select" as const,
    value: current,
    options: models.map((value) => {
      const levels = levelsByModel?.[value];
      return {
        value,
        name: value,
        ...(levels === undefined ? {} : { thinkingLevels: [...levels] }),
      };
    }),
  };
}

function agentOption(current: string, pinned: string) {
  return {
    id: "agent",
    name: "Agent",
    type: "select" as const,
    value: current,
    options: [
      { value: "default", name: "Default" },
      { value: pinned, name: pinned },
    ],
  };
}
function thinkingOption(
  levels: readonly string[],
  id = "thinking",
  category?: string,
  current?: string,
) {
  return {
    id,
    name: "Thinking",
    type: "select" as const,
    value: current !== undefined && levels.includes(current) ? current : (levels[0] ?? ""),
    ...(category === undefined ? {} : { category }),
    options: levels.map((value) => ({ value, name: value })),
  };
}

export function makeStubCreateAgent(config: StubConfig = {}) {
  const calls: StubCalls = {
    options: [],
    setModel: [],
    setConfigOption: [],
    prompts: [],
    promptBlocks: [],
    forks: [],
    elicitations: [],
    rewinds: [],
    cancels: 0,
    releaseRunTask: null,
    releaseSetConfigOption: null,
    rejectRunTask: null,
    loads: [],
    creates: 0,
    disposed: 0,
    unknownListeners: new Set(),
    fireUnknownNotification(method: string, params: unknown): void {
      for (const listener of [...calls.unknownListeners]) listener({ method, params });
    },
  };
  const models = config.models ?? ["fake-model-a", "fake-model-b"];
  let active: SessionHandle | null = null;
  let runAttempts = 0;
  let holdsUsed = 0;
  let setModelRejections = 0;
  let configOptionRejections = 0;

  const createAgent = async (options: VibeCoreOptions): Promise<VibeAgent> => {
    calls.creates += 1;
    calls.options.push(options);
    const agent = {
      ledger: {
        agentInfo: { name: "fake-vibe", version: config.version ?? "3.2.2" },
        raw: {
          agentCapabilities: {
            promptCapabilities: { image: config.image ?? false },
          },
        },
      },
      processManager: { killAllSync: () => 0 },
      client: {
        onUnknownNotification: (listener: (event: { method: string; params: unknown }) => void) => {
          calls.unknownListeners.add(listener);
          return () => {
            calls.unknownListeners.delete(listener);
          };
        },
        request: async (method: string, params?: unknown) => {
          if (method === "session/set_config_option") {
            const record = params as { configId?: string; value?: string };
            const requested = record.value ?? "";
            const confirmed = requested;
            return {
              configOptions: [
                { id: record.configId ?? "thinking", currentValue: confirmed },
              ],
            };
          }
          if (method === "session/fork") {
            const record = params as { messageId?: string };
            calls.forks.push(record.messageId ?? "");
            return { sessionId: "sess-forked" };
          }
          if (method === "session/close") {
            return {};
          }
          if (method === "_identity/read") {
            return config.identity ?? { id: "acct-stub" };
          }
          if (method === "_account/read") {
            return (
              config.account ?? {
                status: "ready",
                plan: { kind: "chat", title: "Pro" },
                budget: {
                  usagePercentage: 10,
                  resetAt: "2099-01-01T00:00:00.000Z",
                  paygEnabled: false,
                },
              }
            );
          }
          throw new Error(`unexpected method ${method}`);
        },
      },
      session: {
        get active() {
          return active;
        },
        fork: async (_sessionId: string, messageId: string) => {
          calls.forks.push(messageId);
          active = {
            sessionId: "sess-forked",
            cwd: options.projectDir,
            createdAt: 0,
            modes: null,
            configOptions: [
              modelOption(models, models[0] ?? "", config.thinkingLevelsByModel),
              ...(config.pinnedAgent === undefined
                ? []
                : [agentOption(config.pinnedAgent, config.pinnedAgent)]),
            ],
            resumed: false,
          } as SessionHandle;
          return active;
        },
        load: async (sessionId: string) => {
          calls.loads.push(sessionId);
          if (config.failLoad === true) {
            throw new Error(`Session not found: ${sessionId}`);
          }
          for (const [index, text] of (config.replayUserTexts ?? []).entries()) {
            options.onEvent?.({
              sessionId,
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text },
                messageId: `replay-${index}`,
              },
            } as never);
          }
          active = {
            sessionId,
            cwd: options.projectDir,
            createdAt: 0,
            modes: null,
            configOptions: [
              modelOption(models, models[0] ?? "", config.thinkingLevelsByModel),
              ...(config.pinnedAgent === undefined
                ? []
                : [agentOption(config.pinnedAgent, config.pinnedAgent)]),
            ],
            ...(config.workspaceTrust === undefined
              ? {}
              : { workspaceTrust: config.workspaceTrust }),
            resumed: true,
          } as SessionHandle;
          return active;
        },
      },
      createSession: async (): Promise<SessionHandle> => {
        active = {
          sessionId: "sess-stub",
          cwd: options.projectDir,
          createdAt: 0,
          modes: null,
          configOptions: [
              modelOption(models, models[0] ?? "", config.thinkingLevelsByModel),
              ...(config.pinnedAgent === undefined
                ? []
                : [agentOption(config.pinnedAgent, config.pinnedAgent)]),
            ],
          ...(config.workspaceTrust === undefined
            ? {}
            : { workspaceTrust: config.workspaceTrust }),
          resumed: false,
        } as SessionHandle;
        return active;
      },
      setModel: async (model: string) => {
        calls.setModel.push(model);
        if (
          config.rejectSetModelFor?.has(model) === true &&
          (config.rejectSetModelTimes === undefined ||
            setModelRejections < config.rejectSetModelTimes)
        ) {
          setModelRejections += 1;
          throw new ConfigOptionRejectedError("model", model);
        }
        if (config.failSetModelFor?.has(model) === true) {
          throw new Error(`unknown model '${model}'`);
        }
        const levels = config.thinkingByModel?.[model] ?? [];
        const previousAgent = (active as SessionHandle | null)?.configOptions?.find(
          (option) => option.id === "agent",
        );
        active = {
          ...(active as SessionHandle),
          configOptions: [
            modelOption(models, model, config.thinkingLevelsByModel),
            ...(levels.length > 0
              ? [
                  thinkingOption(
                    levels,
                    config.thinkingOptionId,
                    config.thinkingCategory,
                    config.defaultThinkingByModel?.[model],
                  ),
                ]
              : []),
            ...(previousAgent === undefined ? [] : [previousAgent]),
          ],
        } as SessionHandle;
        return modelOption(models, model);
      },
      setConfigOption: async (configId: string, value: string) => {
        calls.setConfigOption.push({ configId, value });
        if (config.holdSetConfigOption === true && configId === "thinking") {
          await new Promise<void>((resolveHold) => {
            calls.releaseSetConfigOption = resolveHold;
          });
        }
        const activeModel = active?.configOptions?.find(
          (option) => option.id === "model",
        )?.value;
        const countRejection =
          config.failSetConfigOption !== true &&
          config.failSetConfigOptionTimes !== undefined &&
          configOptionRejections < config.failSetConfigOptionTimes;
        if (
          config.failSetConfigOption === true ||
          countRejection ||
          (configId === "thinking" &&
            typeof activeModel === "string" &&
            config.failThinkingForModels?.has(activeModel) === true)
        ) {
          if (
            config.failSetConfigOption !== true &&
            config.failSetConfigOptionTimes !== undefined
          ) {
            configOptionRejections += 1;
          }
          throw new ConfigOptionRejectedError(configId, value);
        }
        if (configId === "agent" && active !== null) {
          const handle = active as SessionHandle;
          active = {
            ...handle,
            configOptions: handle.configOptions?.map((option) =>
              option.id === "agent" ? { ...option, value } : option,
            ),
          } as SessionHandle;
        }
        // Facade thinking writes are acknowledged without snapshot
        // equality (F11: the real snapshot never moves on thinking
        // writes); only explicit failures above reject.
        return { id: configId, name: configId, type: "select", value };
      },
      runTask: async (
        prompt: string | readonly unknown[],
        runOptions?: { readonly signal?: AbortSignal },
      ) => {
        const blocks = typeof prompt === "string" ? [{ type: "text", text: prompt }] : [...prompt];
        calls.promptBlocks.push(blocks);
        const firstText = blocks.find(
          (block): block is { type: "text"; text: string } =>
            typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text",
        );
        calls.prompts.push(firstText?.text ?? "");
        await config.onPrompt?.(firstText?.text ?? "", runOptions?.signal);
        if (config.failPreAdmission === true) {
          throw Object.assign(new Error("invalid params"), { code: -32602 });
        }
        if (runAttempts < (config.failStaleTimes ?? 0)) {
          runAttempts += 1;
          throw new Error("A turn is already running for this session");
        }
        runAttempts += 1;
        if (config.failRunTask === true) {
          throw new Error("agent exploded");
        }
        if (config.firstRunError !== undefined && runAttempts === 1) {
          if (config.firstRunError.afterEvents === true) {
            for (const update of config.eventsOnRun ?? []) {
              options.onEvent?.({ sessionId: "sess-stub", update } as never);
            }
          }
          throw config.firstRunError.error;
        }
        if (config.failOnAbort === true) {
          await new Promise<void>((resolveAbort, rejectAbort) => {
            const signal = runOptions?.signal;
            const abort = (): void => {
              rejectAbort(
                signal?.reason instanceof Error ? signal.reason : new Error("aborted"),
              );
            };
            if (signal?.aborted === true) {
              abort();
              return;
            }
            signal?.addEventListener("abort", abort, { once: true });
            calls.releaseRunTask = () => {
              signal?.removeEventListener("abort", abort);
              resolveAbort();
            };
          });
          return {
            stopReason: "cancelled",
            durationMs: 1,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          };
        }
        const holdLimit = config.holdRunTaskTimes ?? (config.holdRunTask === true ? 1 : 0);
        if (holdsUsed < holdLimit) {
          holdsUsed += 1;
          await new Promise<void>((resolveHold, rejectHold) => {
            calls.releaseRunTask = resolveHold;
            calls.rejectRunTask = rejectHold;
          });
        }
        for (const update of config.eventsOnRun ?? []) {
          options.onEvent?.({ sessionId: "sess-stub", update } as never);
        }
        if (config.elicitOnRun !== undefined) {
          const handler = (
            options.handlers as { elicitationCreate?: (req: unknown) => Promise<unknown> } | undefined
          )?.elicitationCreate;
          if (handler !== undefined) {
            calls.elicitations.push(await handler(config.elicitOnRun));
          }
        }
        if (config.titleOnRun !== undefined) {
          options.onEvent?.({
            sessionId: "sess-stub",
            update: { sessionUpdate: "session_info_update", title: config.titleOnRun },
          } as never);
        }
        for (const [index, text] of (config.chunks ?? ["hello"]).entries()) {
          options.onEvent?.({
            sessionId: "sess-stub",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text },
              messageId: `msg-${index}`,
            },
          } as never);
        }
        return {
          stopReason: config.stopReason ?? "end_turn",
          durationMs: 1,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      },
      fork: async (_sessionId: string, messageId: string) => {
        calls.forks.push(messageId);
        const previousModel = active?.configOptions?.find(
          (option) => option.id === "model",
        )?.value;
        const modelId =
          typeof previousModel === "string" ? previousModel : (models[0] ?? "");
        const levels = config.thinkingByModel?.[modelId] ?? [];
        active = {
          sessionId: "sess-forked",
          cwd: options.projectDir,
          createdAt: 0,
          modes: null,
          configOptions: [
            modelOption(models, modelId, config.thinkingLevelsByModel),
            ...(levels.length > 0
              ? [
                  thinkingOption(
                    levels,
                    config.thinkingOptionId,
                    config.thinkingCategory,
                    config.defaultThinkingByModel?.[modelId],
                  ),
                ]
              : []),
            ...(config.pinnedAgent === undefined
              ? []
              : [agentOption(config.pinnedAgent, config.pinnedAgent)]),
          ],
          resumed: false,
        } as SessionHandle;
        return active;
      },
      cancel: () => {
        calls.cancels += 1;
        calls.releaseRunTask?.();
      },
      rewindTo: async (_sessionId: string, messageId: string) => {
        calls.rewinds.push(messageId);
      },
      dispose: async () => {
        calls.disposed += 1;
        calls.releaseRunTask?.();
      },
    };
    return agent as unknown as VibeAgent;
  };

  return { createAgent, calls };
}
