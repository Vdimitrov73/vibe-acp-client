/**
 * opencode-vibe-provider: OpenCode v2 provider plugin that registers every
 * model the installed `vibe-acp` advertises (provider id `vibe-agent`) and
 * serves each OpenCode session through one persistent Vibe session via the
 * shared facade (`vibe-acp-client/vibe`); a call without a session id gets a
 * throwaway one. Picking a Vibe model in OpenCode is then all the user does:
 * no delegation prompt, no per-model configuration.
 *
 * Registration, in order: reap guard, discovery (throwaway session/new, no
 * prompt), `ctx.provider.transform` (provider + models) plus a provider
 * reload, `ctx.aisdk.hook` ("sdk" supplies the language-model factory),
 * `ctx.session.hook` ("model.request" stamps the session directory the call
 * must run in; "compaction" answers host compaction deterministically with
 * no model call, src/compaction.ts; "title" answers title requests from
 * the cached Vibe title or the first user line, src/title.ts; "retry"
 * vetoes host retries of Vibe turns so a turn is never replayed into a
 * persistent session).
 * The cleanup disposes the registrations and then the guard.
 *
 * Global process handlers: exactly one (`installReapOnlyGuard`), removed in
 * the cleanup. No signal handlers, no exit-code mutation, no credential access.
 */

import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { isAbsolute } from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  installReapOnlyGuard,
  type VibeAgent,
  type VibeCoreOptions,
} from "vibe-acp-client/vibe";
import { shouldRefreshCatalog } from "./catalog-cache.js";
import { COMPACTION_FALLBACK, compactSummary } from "./compaction.js";
import { readPrices, type Price } from "./cost.js";
import {
  catalogCacheIdentity,
  discoverModels,
  type Discovery,
  type DiscoveryDeps,
} from "./discovery.js";
import {
  CWD_HEADER,
  VibeLanguageModel,
  type VibeModelDeps,
} from "./language-model.js";
import { AttachmentStore, attachmentDirOf } from "./attachments.js";
import { accountReaders } from "./billing.js";
import { HostBridge } from "./bridge.js";
import { resolveBridgeBinary } from "./bridge-binary.js";
import { connectLoopbackForms } from "./form-service.js";
import { handleElicitation, type FormSurface } from "./forms.js";
import { opencodeConfigOf } from "./instructions.js";
import { fileURLToPath } from "node:url";
import { outputLimitsFor } from "./limits.js";
import { Notifier } from "./notify.js";
import { taskCharsForContext } from "./prompt.js";
import { createProviderRpcHandlers, PROVIDER_RPC } from "./rpc.js";
import { FileSessionStore, sessionStorePath } from "./store.js";
import {
  catalogCachePath,
  readSettingsFile,
  resolveOptions,
  settingsPath,
} from "./settings.js";
import {
  GENERATION_HEADER,
  registerGeneration,
  retireGeneration,
} from "./router.js";
import { SessionRegistry } from "./sessions.js";
import { registerBundledHostToolsSkill } from "./skill.js";
import { fallbackTitle } from "./title.js";
import { buildCatalog, PACKAGE_NAME, PROVIDER_ID, PROVIDER_PACKAGE } from "./publish.js";
import { createSemaphore } from "./semaphore.js";
import { resolveThinking } from "./thinking.js";
import { createTurnTrace, perfTraceConfigFromEnv, tracePathFromEnv } from "./turn-trace.js";

const PLUGIN_ID = "opencode-vibe-provider";
const AGENT_HEADER = "x-vibe-agent-agent";

type AgentProcessManager = Parameters<typeof installReapOnlyGuard>[0];

export interface ProviderPluginDeps {
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly discover?: (deps: DiscoveryDeps) => Promise<Discovery>;
  /** Directory discovery runs in; defaults to the server process cwd. */
  readonly projectDir?: string;
  /** Settings file override (tests); defaults to the config-dir file. */
  readonly settingsPath?: string;
  /** Catalogue cache override (tests). */
  readonly catalogCachePath?: string;
  /** Clock for cache TTL decisions (tests). */
  readonly now?: () => number;
  /** Session-row store file override (tests). */
  readonly sessionStorePath?: string;
  /** Attachment store directory override (tests). */
  readonly attachmentDir?: string;
  /** Force a catalogue cache rebuild regardless of env (tests). */
  readonly refreshCatalog?: boolean;
}

function createReapTarget(live: Set<AgentProcessManager>): AgentProcessManager {
  return {
    killAllSync: (): number => {
      let killed = 0;
      for (const manager of live) killed += manager.killAllSync();
      return killed;
    },
  } as unknown as AgentProcessManager;
}

export function createProviderPlugin(deps: ProviderPluginDeps = {}) {
  const createAgent = deps.createAgent;
  const discover = deps.discover ?? discoverModels;
  const projectDir = deps.projectDir ?? process.cwd();

  return Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
      const perfConfig = perfTraceConfigFromEnv(process.env);
      const perfEnabled = perfConfig.perfEnabled;
      const setupStart = perfEnabled ? performance.now() : 0;
      const liveManagers = new Set<AgentProcessManager>();
      const detachGuard = installReapOnlyGuard(createReapTarget(liveManagers));
      const notifier = new Notifier();
      const settingsFilePath = deps.settingsPath ?? settingsPath();
      const fileResult = readSettingsFile(settingsFilePath);
      const resolved = resolveOptions(ctx.options, fileResult.settings, settingsFilePath);
      const options = resolved.options;
      // A bridged OpenCode subagent is the only delegation path OpenCode can
      // see. Vibe's built-in agents.spawn is never sent through the host
      // permission bridge, so text instructions cannot stop a model from
      // using it. Vibe's environment config layer outranks user and project
      // config.toml; turning this feature off removes Vibe's internal agent
      // tools from the runtime while the host subagent stays advertised.
      const subagentAdvertised =
        Array.isArray(options.hostTools) && options.hostTools.includes("subagent");
      const providerEnv: Readonly<Record<string, string>> | undefined =
        subagentAdvertised ? { VIBE_ENABLE_SUBAGENTS: "false" } : undefined;
      const reportBridgeUnavailable = (detail: string): void => {
        if (!subagentAdvertised) {
          notifier.warn(detail);
          return;
        }
        notifier.warn(
          `${detail} Vibe internal subagents remain disabled (VIBE_ENABLE_SUBAGENTS=false) ` +
            `because hostTools includes "subagent", so subagent delegation is unavailable ` +
            "until the bridge starts (fail-closed).",
        );
      };
      for (const warning of [...fileResult.warnings, ...resolved.warnings]) {
        notifier.warn(warning);
      }
      const semaphore = createSemaphore(options.concurrency);
      // Mistral prices filled by the provider transform below; read per bill.
      const prices = new Map<string, Price>();
      let rpcRegistration:
        | {
            dispose(): Promise<void>;
            events: { emit(name: string, payload: unknown): Promise<void> | void };
          }
        | undefined;
      const emitRpc = (name: string, payload: unknown): void => {
        try {
          void Promise.resolve(rpcRegistration?.events.emit(name, payload)).catch(
            () => undefined,
          );
        } catch {
          // A surface that went away costs the event, not the turn.
        }
      };
      notifier.setSink((level, message) => emitRpc("notice", { level, message }));
      const turnTrace = createTurnTrace({
        path: tracePathFromEnv(process.env),
        ...perfConfig,
        onWarning: (message) => notifier.warn(message),
        onRecord: (record) => emitRpc("turn", record),
      });
      // Bundled host-tools skill (Wave 2): registered in-process when the host
      // exposes ctx.skill.transform; absent API degrades with one notice.
      const skillRegistration = await registerBundledHostToolsSkill(ctx, (message) =>
        notifier.warn(message),
      );
      // Filled by discovery below; read per call through the closures.
      const contextByModel = new Map<string, number>();
      const visionByModel = new Map<string, boolean>();
      const configDir = opencodeConfigOf(process.env);

      const permissionSource: NonNullable<VibeModelDeps["permission"]> = {
        permission: {
          assert: (input) =>
            (ctx.permission.assert as (value: unknown) => Promise<void>)(input),
        },
      };
      const trackAgent = (agent: VibeAgent): (() => void) => {
        liveManagers.add(agent.processManager);
        return () => {
          liveManagers.delete(agent.processManager);
        };
      };
      // Elicitation surface (R14, F13 loopback-first): prefer the local
      // service's HTTP form API (PID-verified loopback; its form.created
      // events carry the location tag attached clients require to render
      // live). The plugin ctx.session.form domain is the fallback: forms
      // there render only on client open/hydration, so the unseen grace
      // applies to them (forms.ts). When neither surface connects, the
      // capability is simply never advertised and everything else is
      // unaffected (the host-tools bridge may still carry `question`).
      const connectForms = async (): Promise<FormSurface | undefined> => {
        if (options.elicitationTransport !== "plugin") {
          const connection = await connectLoopbackForms({ hostPID: process.pid });
          if (connection.surface !== undefined) return connection.surface;
          if (options.elicitationTransport === "loopback") {
            notifier.warn(
              `elicitation: loopback form service unavailable (${connection.disabled ?? "unknown reason"}); questions will not be asked`,
            );
            return undefined;
          }
          const fallback = formSurfaceOf(ctx);
          if (fallback === undefined) {
            notifier.warn(
              `elicitation: loopback form service unavailable (${connection.disabled ?? "unknown reason"}); questions will not be asked`,
            );
          }
          return fallback;
        }
        return formSurfaceOf(ctx);
      };
      const formsStart = perfEnabled ? performance.now() : 0;
      const formHolder: { current?: FormSurface } = {
        current: await connectForms(),
      };
      const formsMs = perfEnabled ? performance.now() - formsStart : 0;
      let reconnecting: Promise<void> | undefined;
      const ensureFormSurface = async (): Promise<FormSurface | undefined> => {
        const current = formHolder.current;
        if (current !== undefined && current.usable?.() !== false) return current;
        reconnecting ??= connectForms()
          .then((surface) => {
            formHolder.current = surface;
          })
          .finally(() => {
            reconnecting = undefined;
          });
        await reconnecting;
        return formHolder.current;
      };
      const elicitation =
        formHolder.current === undefined
          ? undefined
          : async (request: unknown, ectx: { sessionID: string; signal: AbortSignal }) => {
              const surface = await ensureFormSurface();
              if (surface === undefined) return { action: "decline" as const };
              return handleElicitation(
                surface,
                request,
                ectx,
                undefined,
                options.elicitationUnseenGraceMs,
              );
            };

      // Host-tools bridge (R15): enabled only by an explicit hostTools
      // allowlist in vibe-agent.json (Phase 3 default OFF, D4). The
      // interpreter Vibe spawns bridge.mjs under is resolved absolutely
      // (N5: VIBE_AGENT_BRIDGE_BINARY override, then PATH, then the
      // standard Node locations - never process.execPath, which under a
      // packaged host is not Node). When no Node resolves, the bridge
      // stays disabled with a notice and the provider keeps serving; a
      // bind failure likewise disables the bridge, never the provider.
      const bridgeRequested =
        Array.isArray(options.hostTools) && options.hostTools.length > 0;
      let bridge: HostBridge | undefined;
      let bridgeMs = 0;
      if (bridgeRequested) {
        const bridgeResolveStart = perfEnabled ? performance.now() : 0;
        const resolution = await resolveBridgeBinary({
          ...(options.bridgeBinary === undefined ? {} : { configBinary: options.bridgeBinary }),
        });
        if (perfEnabled) bridgeMs += performance.now() - bridgeResolveStart;
        if (resolution.ok) {
          bridge = new HostBridge(
            {
              binary: resolution.binary,
              script: fileURLToPath(new URL("./bridge.mjs", import.meta.url)),
              onDisabled: (message) => reportBridgeUnavailable(message),
              onFrameError: (message) => notifier.warn(message),
            },
            {
              onHello: (sessionID, transport) =>
                sessionsHolder.current?.sendAdvertisedTools(sessionID, transport),
              onCall: (sessionID, rpcId, tool, input) =>
                sessionsHolder.current?.handleBridgeCall(sessionID, rpcId, tool, input),
              onCancel: (sessionID, rpcId) =>
                sessionsHolder.current?.handleBridgeCancel(sessionID, rpcId),
              onClose: (sessionID) => sessionsHolder.current?.handleBridgeClose(sessionID),
            },
          );
        } else {
          reportBridgeUnavailable(resolution.detail);
        }
      }

      // Persistent per-OpenCode-session Vibe sessions (Tier 2); the language
      // model falls back to ephemeral calls when no session id is present.
      const sessionsHolder: { current?: SessionRegistry } = {};
      const sessions = new SessionRegistry({
        ...(createAgent === undefined ? {} : { createAgent }),
        ...(options.binary === undefined ? {} : { executablePath: options.binary }),
        ...(options.args === undefined ? {} : { agentArgs: options.args }),
        ...(providerEnv === undefined ? {} : { env: providerEnv }),
        permission: permissionSource,
        trackAgent,
        getPrice: (modelId) => prices.get(modelId),
        onCost: (sessionID, usd) => emitRpc("cost", { sessionID, usd }),
        trace: turnTrace,
        store: new FileSessionStore(
          deps.sessionStorePath ?? sessionStorePath(configDir),
        ),
        attachments: new AttachmentStore(
          deps.attachmentDir ?? attachmentDirOf(configDir),
        ),
        visionForModel: (modelId) => visionByModel.get(modelId),
        ...accountReaders(),
        allowPayg: options.allowPayg ?? false,
        onNotice: (level, message) => notifier.notice(level, message),
        ...(elicitation === undefined ? {} : { elicitation }),
        ...(bridge === undefined ? {} : { bridge, hostTools: options.hostTools ?? null }),
        // A later Vibe title replaces the host title only while the host
        // still shows a title this plugin owns; a user rename wins forever.
        onVibeTitle: async (sessionID, title) => {
          const registry = sessionsHolder.current;
          if (registry === undefined) return;
          const located = (await (ctx.session.get as (input: unknown) => Promise<unknown>)({
            sessionID,
          })) as { readonly title?: unknown } | null;
          const current =
            typeof located?.title === "string" ? located.title : undefined;
          if (current === undefined) return;
          if (!registry.ownsTitle(sessionID, current)) {
            registry.clearClaimedTitle(sessionID);
            return;
          }
          await (ctx.session.update as (input: unknown) => Promise<void>)({
            sessionID,
            title,
          });
          registry.adoptTitle(sessionID, title);
        },
        ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
        ...(options.prestart === undefined ? {} : { prestart: options.prestart }),
        ...(options.startupTimeoutMs === undefined
          ? {}
          : { startupTimeoutMs: options.startupTimeoutMs }),
        ...(options.promptIdleTimeoutMs === undefined
          ? {}
          : { promptIdleTimeoutMs: options.promptIdleTimeoutMs }),
      });
      sessionsHolder.current = sessions;
      // Generation routing (R9): a cached language model from a previous
      // activation resolves the live registry per request by this id.
      const generation = randomUUID();
      registerGeneration(generation, sessions);

      if (bridge !== undefined) {
        const bridgeStartAt = perfEnabled ? performance.now() : 0;
        await bridge.start();
        if (perfEnabled) bridgeMs += performance.now() - bridgeStartAt;
      }

      const modelDeps: VibeModelDeps = {
        semaphore,
        permission: permissionSource,
        sessions,
        trace: turnTrace,
        visionForModel: (modelId) => visionByModel.get(modelId),
        ...accountReaders(),
        allowPayg: options.allowPayg ?? false,
        attachments: new AttachmentStore(
          deps.attachmentDir ?? attachmentDirOf(configDir),
        ),
        ...(elicitation === undefined ? {} : { elicitation }),
        ...(createAgent === undefined ? {} : { createAgent }),
        ...(options.binary === undefined ? {} : { executablePath: options.binary }),
        ...(options.args === undefined ? {} : { agentArgs: options.args }),
        ...(providerEnv === undefined ? {} : { env: providerEnv }),
        ...(options.startupTimeoutMs === undefined
          ? {}
          : { startupTimeoutMs: options.startupTimeoutMs }),
        ...(options.promptIdleTimeoutMs === undefined
          ? {}
          : { promptIdleTimeoutMs: options.promptIdleTimeoutMs }),
        onNotice: (level, message) => notifier.notice(level, message),
        trackAgent,
        taskCharsForModel: (modelId) =>
          taskCharsForContext(contextByModel.get(modelId)),
      };

      // Outlives setup() as a background refresh, so teardown can abort it.
      const discoveryAbort = new AbortController();
      const discoveryStart = perfEnabled ? performance.now() : 0;
      const discovery = await discover({
        projectDir,
        ...(createAgent === undefined ? {} : { createAgent }),
        ...(options.binary === undefined ? {} : { executablePath: options.binary }),
        ...(options.args === undefined ? {} : { agentArgs: options.args }),
        ...(providerEnv === undefined ? {} : { env: providerEnv }),
        ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
        cachePath: deps.catalogCachePath ?? catalogCachePath(),
        ...(await catalogCacheIdentity(options.binary)),
        startupTimeoutMs: options.startupTimeoutMs,
        trackAgent,
        signal: discoveryAbort.signal,
        refreshCatalog: deps.refreshCatalog ?? shouldRefreshCatalog(process.env),
        onWarning: (message) => notifier.warn(message),
        ...(deps.now === undefined ? {} : { now: deps.now }),
      });
      const discoveryMs = perfEnabled ? performance.now() - discoveryStart : 0;
      if (discovery.kind === "ok") {
        for (const model of discovery.models) {
          if (model.context !== undefined) contextByModel.set(model.id, model.context);
          if (model.vision !== undefined) visionByModel.set(model.id, model.vision);
        }
        // thinkingByModel entries naming models this catalogue does not
        // carry are reported once and otherwise inert.
        for (const modelId of Object.keys(options.thinkingByModel ?? {})) {
          if (!discovery.models.some((model) => model.id === modelId)) {
            notifier.warn(
              `thinkingByModel names unknown model "${modelId}"; the entry is ignored`,
            );
          }
        }
      }

      const thinkingWarned = new Set<string>();
      const thinkingFor = (
        modelId: string,
        levels: readonly string[],
      ): string | null | undefined => {
        const wanted = options.thinkingByModel?.[modelId] ?? options.thinking;
        if (wanted === undefined) return undefined;
        if (wanted === null) return null;
        const resolved = resolveThinking(wanted, levels);
        if (resolved.clamped) {
          if (!thinkingWarned.has(modelId)) {
            thinkingWarned.add(modelId);
            notifier.warn(
              `thinking level "${wanted}" is not advertised for model "${modelId}"; clamped to "${resolved.level}"`,
            );
          }
          return resolved.level;
        }
        if (resolved.level === null) {
          if (!thinkingWarned.has(modelId) && resolved.reason !== "off-omitted") {
            thinkingWarned.add(modelId);
            notifier.warn(
              `thinking level "${wanted}" cannot be offered for model "${modelId}"; no thinking setting is published`,
            );
          }
          return null;
        }
        return resolved.level;
      };

      if (discovery.kind === "ok") sessions.warmSpare(projectDir);

      const publishStart = perfEnabled ? performance.now() : 0;
      const providerRegistration = await ctx.provider.transform((editor) => {
        const mistral = editor.get("mistral");
        const mistralModels = mistral?.models as
          | ReadonlyMap<string, unknown>
          | undefined;
        for (const [id, price] of readPrices(mistralModels)) prices.set(id, price);
        const catalog = buildCatalog(discovery, {
          ...(discovery.kind !== "ok" || mistralModels === undefined
            ? {}
            : { outputLimits: outputLimitsFor(discovery.models, mistralModels) }),
          thinkingFor,
        });
        editor.add({ info: catalog.info, models: [...catalog.models] });
      });
      // The provider table is snapshotted before plugin transforms run;
      // reload republishes it with the added provider (the reference
      // provider app reloads the same way after a catalogue change).
      await ctx.provider.reload?.().catch(() => undefined);
      const sdkRegistration = await ctx.aisdk.hook(
        "sdk",
        (event) => {
          if (event.package !== PACKAGE_NAME && event.package !== PROVIDER_PACKAGE) return;
          event.sdk = {
            languageModel: (modelID: string) => new VibeLanguageModel(modelID, modelDeps),
          };
        },
        { providerID: PROVIDER_ID },
      );
      // Diagnostics RPC (R18): best effort - a refused registration costs
      // the toast channel, never activation (notices still reach stderr/file).
      try {
        const rpc = (ctx as { rpc?: { register?: unknown } }).rpc;
        if (typeof rpc?.register === "function") {
          rpcRegistration = (await (
            rpc.register as (
              definition: unknown,
              handlers: unknown,
            ) => Promise<typeof rpcRegistration>
          )(PROVIDER_RPC, createProviderRpcHandlers({
            notifier,
            costFor: (sessionID) => sessions.costFor(sessionID),
            turns: () => turnTrace.list(),
          }))) as typeof rpcRegistration;
        }
      } catch {
        rpcRegistration = undefined;
      }

      // Context hook (R15/R16): snapshots anchors/serving ids/foreign
      // turns and publishes pending wakes the request carries.
      const contextRegistration = await ctx.session.hook(
        "context",
        (event) => {
          try {
            const wakes = sessions.observeContext(
              String(event.sessionID),
              event.messages as readonly unknown[],
            );
            if (wakes.length > 0) {
              (event.options as Record<string, unknown>)["wakes"] = {
                notifications: [...wakes],
              };
            }
          } catch {
            // Observation is best effort; delivery proceeds without wakes.
          }
        },
        { providerID: PROVIDER_ID },
      );

      const sessionRegistration = await ctx.session.hook(
        "model.request",
        async (event) => {
          event.headers[CWD_HEADER] = await resolveSessionCwd(ctx, event.sessionID);
          event.headers[AGENT_HEADER] = String(event.agent);
          event.headers[GENERATION_HEADER] = generation;
        },
        { providerID: PROVIDER_ID },
      );
      // Host compaction is answered deterministically from the request (no
      // model call); the registry also observes what the checkpoint covered
      // so the next turn can mirror it into the persistent Vibe session.
      const compactionRegistration = await ctx.session.hook(
        "compaction",
        (event) => {
          try {
            sessions.observeCompaction(String(event.sessionID), event.messages);
          } catch {
            // Observation is best effort; the summary below still answers.
          }
          try {
            event.result = { summary: compactSummary(event.messages) };
          } catch {
            event.result = { summary: COMPACTION_FALLBACK };
          }
        },
        { providerID: PROVIDER_ID },
      );

      // Title requests are answered without a model call: Vibe's cached
      // session title when it has arrived, else the first user line. The
      // answer is claimed so a later Vibe title can still be adopted while
      // the host shows it (see onVibeTitle above).
      const titleRegistration = await ctx.session.hook(
        "title",
        (event) => {
          const sessionID = String(event.sessionID);
          let answer: string;
          try {
            answer = sessions.titleFor(sessionID) ?? fallbackTitle(event.messages);
          } catch {
            answer = "Vibe session";
          }
          event.result = answer;
          sessions.claimTitle(sessionID, answer);
        },
        { providerID: PROVIDER_ID },
      );

      // Retry veto (N1): the host never replays a Vibe turn. A retried
      // request would re-deliver a prompt into a persistent session
      // whose delivery lineage and inflight state have already moved
      // on, risking a duplicate send. Scoped to this provider at
      // registration and re-checked against the event model, so other
      // providers' retry decisions are untouched. (Adapted from
      // PVLPM/opencode-vibe-agent's retry veto.)
      const retryRegistration = await ctx.session.hook(
        "retry",
        (event) => {
          if (String(event.model.providerID) === PROVIDER_ID) {
            event.decision = { retry: false };
          }
        },
        { providerID: PROVIDER_ID },
      );

      // Host events: deletions, wakes/steer (R15), lineage branches (R16),
      // and bridged permission asks. One subscription, defensive parsing:
      // payload shapes are the host's, narrowed per field.
      const handleHostEvent = (event: unknown): void => {
        const record = asRecord(event) ?? {};
        const props = asRecord(record["properties"]) ?? asRecord(record["data"]) ?? record;
        const type =
          textOf(record["type"]) ?? textOf(props["type"]) ?? eventTypeOf(record);
        const sessionKey = deletedSessionID(event);
        if (type === "session.deleted") {
          if (sessionKey !== null) {
            void sessions.disposeSession(sessionKey).catch(() => undefined);
          }
          return;
        }
        const sessionID =
          sessionKey ?? textOf(props["sessionID"]) ?? textOf(props["sessionId"]);
        if (sessionID === null) return;
        const inboxID =
          textOf(props["inboxID"]) ?? textOf(props["id"]) ?? textOf(record["id"]);
        if (type === "session.inbox.enqueued") {
          const item = asRecord(props["item"]);
          const synthetic = item !== undefined && textOf(item["type"]) === "synthetic";
          const delivery = textOf(props["delivery"]) ?? textOf(item?.["delivery"]);
          if (delivery === "steer" && inboxID !== null) {
            sessions.steer(sessionID, inboxID);
          } else if ((item === undefined || synthetic) && inboxID !== null) {
            sessions.noteWake(sessionID, inboxID);
          }
        } else if (type === "session.inbox.cancelled") {
          if (inboxID !== null) {
            sessions.withdrawWake(sessionID, inboxID);
            // N6: a cancelled steer will never arrive; forget it so its
            // recorded cancel does not fire on acceptance.
            sessions.withdrawSteer(sessionID, inboxID);
          }
        } else if (type === "session.inbox.delivery.changed") {
          if (textOf(props["delivery"]) === "steer" && inboxID !== null) {
            sessions.steer(sessionID, inboxID);
          }
          if (textOf(props["delivery"]) === "queued" && inboxID !== null) {
            sessions.noteWake(sessionID, inboxID);
          }
        } else if (type === "session.inbox.delivered") {
          // The host consumed the inbox item into its carrying message
          // (inboxID is a Session.Message.ID by schema): record it
          // committed so a later replay is refused, never redelivered.
          if (inboxID !== null) sessions.commitWake(sessionID, inboxID);
        } else if (type === "session.forked") {
          // N4: the event names the CHILD session (sessionID) plus the
          // parent and a {type: "before"|"through", messageID} boundary.
          const boundary = forkBoundaryOf(props);
          const parentID = textOf(props["parentID"]);
          if (boundary !== null) {
            void sessions
              .applyFork(sessionID, boundary, parentID ?? undefined)
              .catch(() => undefined);
          }
        } else if (type === "session.revert.staged") {
          const boundary = boundaryIdOf(props);
          if (boundary !== null) {
            void sessions.applyRevert(sessionID, boundary).catch(() => undefined);
          }
        } else if (type === "session.revert.cleared") {
          // The host restored the staged revert: drop the cut and reseed so
          // the next turn never replays from a stale trimmed lineage.
          void sessions.clearRevert(sessionID).catch(() => undefined);
        } else if (type === "permission.asked") {
          handlePermissionAskedEvent(ctx, sessions, event, props);
        }
      };

      let stopped = false;
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: [
              "session.deleted",
              "session.inbox.enqueued",
              "session.inbox.cancelled",
              "session.inbox.delivery.changed",
              "session.forked",
              "session.revert.staged",
              "session.revert.cleared",
              "session.revert.committed",
              "session.inbox.delivered",
              "permission.asked",
              // Unstable host event names beyond this SDK typing.
            ] as never,
          })) {
            if (stopped) break;
            handleHostEvent(event);
          }
        } catch {
          // Event stream unavailable: idle retirement still bounds sessions.
        }
      })();
      if (perfEnabled) {
        const now = performance.now();
        turnTrace.recordPerf({
          kind: "setup",
          discoveryKind: discovery.kind,
          formsMs,
          bridgeMs,
          discoveryMs,
          catalogPublishMs: now - publishStart,
          totalMs: now - setupStart,
        });
      }
      return async () => {
        stopped = true;
        // Kill any background discovery child while the reap guard is up.
        discoveryAbort.abort();
        // Each step is isolated: one rejecting dispose() must not skip the
        // session teardown or the reap-guard detach that follow it.
        const step = async (run: () => unknown): Promise<void> => {
          try {
            await run();
          } catch (error) {
            notifier.warn(
              `vibe-agent: a teardown step failed (${error instanceof Error ? error.message : String(error)})`,
            );
          }
        };
        await step(() => skillRegistration?.dispose());
        await step(() => rpcRegistration?.dispose());
        await step(() => contextRegistration.dispose());
        await step(() => bridge?.stop());
        await step(() => titleRegistration.dispose());
        await step(() => retryRegistration.dispose());
        await step(() => compactionRegistration.dispose());
        await step(() => sessionRegistration.dispose());
        await step(() => sdkRegistration.dispose());
        await step(() => providerRegistration.dispose());
        await step(() => retireGeneration(generation, sessions));
        await step(() => sessions.disposeAll());
        await step(() => turnTrace.flush());
        await step(() => detachGuard());
      };
    },
  });
}

export default createProviderPlugin();


/** Session id of a session.deleted event payload, wherever the host puts it. */
function deletedSessionID(event: unknown): string | null {
  if (typeof event !== "object" || event === null) return null;
  const record = event as Record<string, unknown>;
  const candidates = [
    record["sessionID"],
    record["sessionId"],
    (record["properties"] as Record<string, unknown> | null)?.["sessionID"],
    (record["properties"] as Record<string, unknown> | null)?.["sessionId"],
    (record["data"] as Record<string, unknown> | null)?.["sessionID"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

/**
 * The host form surface from `ctx.session.form`, or undefined when the
 * host build does not expose it (capability then stays unadvertised).
 * All host calls are narrowed defensively: shapes are the installed
 * plugin client's promise wrappers, cast through unknown.
 */
function formSurfaceOf(ctx: {
  readonly session: { readonly form?: unknown };
  readonly event: { subscribe(input: unknown): AsyncIterable<unknown> };
}): FormSurface | undefined {
  const domain = ctx.session.form as
    | {
        create?: (input: unknown) => Promise<unknown>;
        get?: (input: unknown) => Promise<unknown>;
        cancel?: (input: unknown) => Promise<unknown>;
      }
    | undefined;
  if (
    domain === undefined ||
    typeof domain.create !== "function" ||
    typeof domain.get !== "function" ||
    typeof domain.cancel !== "function"
  ) {
    return undefined;
  }
  const create = domain.create;
  const get = domain.get;
  const cancel = domain.cancel;
  return {
    create: async (input) => {
      const out = (await create(input)) as { readonly id?: unknown } | null;
      if (typeof out?.id !== "string" || out.id.length === 0) {
        throw new Error("form create returned no id");
      }
      return { id: out.id };
    },
    get: async (sessionID, formID) => {
      const detail = (await get({ sessionID, formID })) as
        | { readonly state?: { readonly status?: unknown; readonly answer?: unknown } }
        | null;
      const state = detail?.state;
      if (state === undefined) return undefined;
      if (state.status === "answered") {
        const answer =
          typeof state.answer === "object" && state.answer !== null
            ? (state.answer as Record<string, unknown>)
            : {};
        return { state: { status: "answered", answer } };
      }
      if (state.status === "cancelled") return { state: { status: "cancelled" } };
      return { state: { status: "pending" } };
    },
    cancel: async (sessionID, formID) => {
      await cancel({ sessionID, formID });
    },
    subscribe: async (listener) => {
      let stopped = false;
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: ["form.replied", "form.cancelled"],
          })) {
            if (stopped) break;
            listener(event);
          }
        } catch {
          // Stream unavailable: the waiter's poll re-reads still settle it.
        }
      })();
      return () => {
        stopped = true;
      };
    },
  };
}

/**
 * Handles a host `permission.asked` event: only a request whose `source.id`
 * matches an outstanding parked bridge call is rejected. Every other
 * permission request belongs to OpenCode (another tool, provider or session)
 * and must be left alone.
 */
export function handlePermissionAskedEvent(
  ctx: { readonly permission?: unknown },
  sessions: Pick<SessionRegistry, "rejectParkByToolCallId">,
  event: unknown,
  props: Record<string, unknown>,
): void {
  const source = asRecord(props["source"]);
  const sourceId = textOf(source?.["id"]);
  if (sourceId === null) return;
  const sessionID = textOf(props["sessionID"]);
  const text =
    "vibe-agent: OpenCode policy asked about a bridged tool, which cannot be " +
    "answered while the call is parked. Allow the tool with an allow rule " +
    '(for example {permissions:[{action:"<tool>",resource:"<resource>",effect:"allow"}]}) ' +
    "or run it from OpenCode directly; this call was refused and nothing ran.";
  if (!sessions.rejectParkByToolCallId(sourceId, text, sessionID ?? undefined)) return;
  const requestID =
    textOf(props["id"]) ?? textOf(props["requestID"]) ?? textOf(asRecord(event)?.["id"]);
  if (requestID === null) return;
  const permission = ctx.permission as
    | { readonly reply?: (input: unknown) => Promise<void> }
    | undefined;
  if (typeof permission?.reply !== "function") return;
  void permission
    .reply({
      sessionID: sessionID ?? "",
      requestID,
      decision: "reject",
      message: text,
    })
    .catch(() => undefined);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function eventTypeOf(record: Record<string, unknown>): string | null {
  const nested = asRecord(record["event"]);
  return textOf(nested?.["type"]) ?? textOf(record["name"]);
}

/** Fork boundary from a `session.forked` payload (N4). */
function forkBoundaryOf(
  props: Record<string, unknown>,
): { readonly type: "before" | "through"; readonly messageID: string } | null {
  const boundary = asRecord(props["boundary"]);
  const messageID = textOf(boundary?.["messageID"]) ?? boundaryIdOf(props);
  if (messageID === null) return null;
  return {
    type: textOf(boundary?.["type"]) === "through" ? "through" : "before",
    messageID,
  };
}

function boundaryIdOf(props: Record<string, unknown>): string | null {
  const boundary = asRecord(props["boundary"]) ?? asRecord(props["to"]);
  return (
    textOf(boundary?.["messageID"]) ??
    textOf(props["messageID"]) ??
    textOf(props["messageId"]) ??
    textOf(asRecord(props["revert"])?.["messageID"])
  );
}

async function resolveSessionCwd(
  ctx: {
    readonly session: {
      get(input: { readonly sessionID: string }): Promise<unknown>;
    };
  },
  sessionID: string,
): Promise<string> {
  try {
    const located = (await ctx.session.get({ sessionID })) as {
      location?: { directory?: unknown };
    };
    const directory = located.location?.directory;
    if (typeof directory === "string" && isAbsolute(directory) && isExistingDir(directory)) {
      return directory;
    }
  } catch {
    // Fall through to the server cwd (the directory the TUI opened).
  }
  return process.cwd();
}

function isExistingDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
