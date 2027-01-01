/**
 * Model discovery: one throwaway vibe-acp session (initialize + session/new,
 * never a prompt) whose advertised `model` config choices become OpenCode
 * models. For each alias the session is switched to that model and its
 * advertised `thinking` choices and default level are read back. One child
 * serves every model; only a model whose switch or default that session
 * cannot confirm costs a fresh child of its own. Choices that are
 * the same model under canonical name and alias collapse to one published
 * model carrying the catalogue/admin context and vision metadata
 * (limits.ts). Failures degrade
 * to a single placeholder model whose reply is the fix, like the reference
 * provider app: activation never fails because the runtime is unavailable.
 *
 * The catalogue cache is stale-while-revalidate: a fresh matching row is
 * served without spawning, and a valid but expired or fingerprint-mismatched
 * row is also served immediately while one deduplicated background probe
 * refreshes the cache file atomically. Only a missing/malformed cache (first
 * run) or an explicit `refreshCatalog` request awaits discovery on the
 * startup path.
 */

import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createVibeAgent,
  discoverExecutable,
  vibeHomeDir,
  type VibeAgent,
  type VibeCoreOptions,
} from "vibe-acp-client/vibe";
import {
  buildCatalogCacheKey,
  CATALOG_CACHE_VERSION,
  catalogCacheRecentlyUpdated,
  clearCatalogCache,
  readCatalogCache,
  readCatalogCacheEntry,
  writeCatalogCache,
  type CatalogCacheRow,
} from "./catalog-cache.js";
import { agentResetOptionId, thinkingOptionId } from "./prompt.js";
import {
  readModelMetadata,
  type ModelMetadata,
  type ModelMetadataIndex,
} from "./limits.js";

export const MIN_RUNTIME_VERSION = "3.2.0";
export const NOT_INSTALLED_MODEL = "vibe-not-installed";
export const OUTDATED_MODEL = "vibe-outdated";

export const NOT_INSTALLED_TEXT =
  "Mistral Vibe (vibe-acp) was not found or could not start. Install it with " +
  "`uv tool install mistral-vibe`, sign in once with `vibe --setup`, then " +
  "restart OpenCode. Nothing was sent to Vibe.";

export const OUTDATED_TEXT =
  "The installed vibe-acp is older than the minimum supported version " +
  `(${MIN_RUNTIME_VERSION}). Upgrade it with \`uv tool upgrade mistral-vibe\`, ` +
  "then restart OpenCode. Nothing was sent to Vibe.";

export interface DiscoveredModel {
  readonly id: string;
  readonly thinking: readonly string[];
  /** Context window from Vibe's model metadata, when known. */
  readonly context?: number;
  /** Vision support from Vibe's model metadata, when known. */
  readonly vision?: boolean;
  /** Every advertised id collapsed into this model (canonical + aliases). */
  readonly aliases?: readonly string[];
  /**
   * Default thinking level for this model: the level its config
   * snapshot displays on a fresh session (discovery probe, F11).
   * Advertised levels are published unfiltered - thinking writes
   * persist per-model and govern generation even though the snapshot
   * never reflects them - so this only fixes which level is default.
   */
  readonly confirmedThinking?: string;
}

export type Discovery =
  | {
      readonly kind: "ok";
      readonly models: readonly DiscoveredModel[];
      readonly image: boolean;
      /** Runtime version the discovery ran against (cache fingerprint). */
      readonly version?: string;
    }
  | {
      readonly kind: "placeholder";
      readonly modelId: typeof NOT_INSTALLED_MODEL | typeof OUTDATED_MODEL;
      readonly text: string;
    };

export interface DiscoveryDeps {
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly projectDir: string;
  readonly executablePath?: string;
  readonly agentArgs?: readonly string[];
  /** Environment overrides forwarded to every discovery child process. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Runtime floor for the outdated placeholder. Defaults to
   * MIN_RUNTIME_VERSION; null disables the check (tests against agents that
   * do not report a real version, e.g. the fake agent's 0.0.0-test).
   */
  readonly minVersion?: string | null;
  /** Model metadata index (defaults to reading the Vibe home files). */
  readonly metadata?: ModelMetadataIndex;
  /** Vibe home override for metadata reads (tests). */
  readonly homeDir?: string;
  /** Discovery cache file (Phase 1, R8); absent disables caching. */
  readonly cachePath?: string;
  /** Cache fingerprint key (configured binary or "path-default"). */
  readonly cacheKey?: string;
  /** Resolved vibe-acp path whose mtime is part of the cache key. */
  readonly resolvedExecutablePath?: string;
  /** Bypass and rebuild the cache even when a fresh row matches (explicit refresh). */
  readonly refreshCatalog?: boolean;
  /** Clock for TTL decisions (tests). */
  readonly now?: () => number;
  /** Discovery diagnostics sink (probe failures); never throws. */
  readonly onWarning?: (message: string) => void;
  /** Spawn + ACP initialize budget for every discovery child (facade default when absent). */
  readonly startupTimeoutMs?: number;
  /** Registers each discovery child for process-exit reaping; returns the untrack. */
  readonly trackAgent?: (agent: VibeAgent) => () => void;
  /** Aborted on plugin teardown: children are killed, nothing more spawns or is cached. */
  readonly signal?: AbortSignal;
}

interface DiscoveryContext {
  readonly createAgent: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly floor: string | null;
  readonly now: () => number;
  readonly vibeHome: string;
  readonly cacheKey: string;
}

const backgroundRefreshes = new Map<string, Promise<void>>();

/**
 * Catalogue cache identity for the configured binary. The server and TUI
 * entrypoints share one cache file, so both must derive its key from the same
 * resolved executable or each would invalidate the other's row.
 */
export async function catalogCacheIdentity(
  binary: string | undefined,
): Promise<Pick<DiscoveryDeps, "cacheKey" | "resolvedExecutablePath">> {
  let resolvedExecutablePath: string | undefined;
  try {
    const resolved = await discoverExecutable(binary);
    if (resolved.found && resolved.executablePath !== null) {
      resolvedExecutablePath = resolved.executablePath;
    }
  } catch {
    // Discovery itself reports the not-installed placeholder.
  }
  return {
    cacheKey: binary ?? "path-default",
    ...(resolvedExecutablePath === undefined ? {} : { resolvedExecutablePath }),
  };
}

interface DiscoveryChild {
  readonly agent: VibeAgent;
  /** Disposes the child and removes its reap registration. */
  readonly release: () => Promise<void>;
}

/** Spawns one discovery child, reap-tracked for its whole life. */
async function spawnDiscoveryAgent(
  deps: DiscoveryDeps,
  ctx: DiscoveryContext,
): Promise<DiscoveryChild> {
  deps.signal?.throwIfAborted();
  const agent = await ctx.createAgent({
    projectDir: deps.projectDir,
    handlers: { fs: false, terminal: false },
    ...(deps.executablePath === undefined ? {} : { executablePath: deps.executablePath }),
    ...(deps.agentArgs === undefined ? {} : { args: [...deps.agentArgs] }),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.startupTimeoutMs === undefined
      ? {}
      : { config: { startupTimeoutMs: deps.startupTimeoutMs } }),
  });
  const untrack = deps.trackAgent?.(agent);
  const kill = (): void => {
    try {
      agent.processManager.killAllSync();
    } catch {
      // A throwing abort listener would crash the host.
    }
  };
  deps.signal?.addEventListener("abort", kill, { once: true });
  const release = async (): Promise<void> => {
    deps.signal?.removeEventListener("abort", kill);
    try {
      await agent.dispose();
    } catch {
      // Discovery is best effort; the placeholder path covers a wedged child.
    } finally {
      untrack?.();
    }
  };
  if (deps.signal?.aborted === true) {
    // Teardown landed while the child was starting: it never gets used.
    await release();
    deps.signal.throwIfAborted();
  }
  return { agent, release };
}

function buildDiscoveryContext(deps: DiscoveryDeps): DiscoveryContext {
  const vibeHome = deps.homeDir ?? vibeHomeDir();
  const configTomlPath = join(vibeHome, "config.toml");
  const configuredBinary = deps.resolvedExecutablePath ?? deps.executablePath;
  const resolvedBinaryPath =
    configuredBinary === undefined ? undefined : resolve(configuredBinary);
  const binaryMtimeMs =
    resolvedBinaryPath === undefined ? undefined : mtimeOf(resolvedBinaryPath);
  const configTomlMtimeMs = mtimeOf(configTomlPath);
  return {
    createAgent: deps.createAgent ?? createVibeAgent,
    floor: deps.minVersion === undefined ? MIN_RUNTIME_VERSION : deps.minVersion,
    now: deps.now ?? Date.now,
    vibeHome,
    cacheKey: buildCatalogCacheKey({
      key: deps.cacheKey ?? "path-default",
      ...(resolvedBinaryPath === undefined ? {} : { resolvedBinaryPath }),
      ...(binaryMtimeMs === undefined ? {} : { binaryMtimeMs }),
      configTomlPath,
      ...(configTomlMtimeMs === undefined ? {} : { configTomlMtimeMs }),
    }),
  };
}

function discoveryFromCache(row: CatalogCacheRow): Discovery {
  return {
    kind: "ok",
    models: row.models,
    image: row.image,
    version: row.version,
  };
}

export async function discoverModels(deps: DiscoveryDeps): Promise<Discovery> {
  const ctx = buildDiscoveryContext(deps);
  if (deps.cachePath !== undefined) {
    if (deps.refreshCatalog === true) {
      clearCatalogCache(deps.cachePath);
    } else {
      const cached = readCatalogCache(deps.cachePath, ctx.cacheKey, ctx.now());
      if (
        cached !== undefined &&
        (ctx.floor === null || meetsFloor(cached.version, ctx.floor))
      ) {
        return discoveryFromCache(cached);
      }
      const stale = readCatalogCacheEntry(deps.cachePath);
      if (
        stale !== undefined &&
        (ctx.floor === null || meetsFloor(stale.version, ctx.floor))
      ) {
        scheduleBackgroundRefresh(deps, ctx);
        return discoveryFromCache(stale);
      }
    }
  }
  return probeModels(deps, ctx);
}

function warnBackgroundFailure(deps: DiscoveryDeps, detail: string): void {
  try {
    deps.onWarning?.(
      `background catalogue refresh failed (${detail}); keeping the cached catalogue`,
    );
  } catch {
    // A throwing diagnostics sink must not become an unhandled rejection.
  }
}

function scheduleBackgroundRefresh(deps: DiscoveryDeps, ctx: DiscoveryContext): void {
  const cachePath = deps.cachePath;
  if (cachePath === undefined) return;
  const pathKey = resolve(cachePath);
  if (backgroundRefreshes.has(pathKey)) return;
  if (catalogCacheRecentlyUpdated(cachePath, ctx.now())) return;
  const task = Promise.resolve()
    .then(async () => {
      if (catalogCacheRecentlyUpdated(cachePath, ctx.now())) return;
      let failure: string | undefined;
      const result = await probeModels(deps, ctx, (error) => {
        failure = error instanceof Error ? error.message : String(error);
      });
      if (result.kind === "placeholder" && deps.signal?.aborted !== true) {
        warnBackgroundFailure(deps, failure ?? `discovery returned ${result.modelId}`);
      }
    })
    .catch((error: unknown) => {
      warnBackgroundFailure(deps, error instanceof Error ? error.message : String(error));
    })
    .finally(() => {
      backgroundRefreshes.delete(pathKey);
    });
  backgroundRefreshes.set(pathKey, task);
}

async function probeModels(
  deps: DiscoveryDeps,
  ctx: DiscoveryContext,
  onError?: (error: unknown) => void,
): Promise<Discovery> {
  const floor = ctx.floor;
  const now = ctx.now;
  const vibeHome = ctx.vibeHome;
  const cacheKey = ctx.cacheKey;
  let child: DiscoveryChild | null = null;
  try {
    child = await spawnDiscoveryAgent(deps, ctx);
    const agent = child.agent;
    if (floor !== null && !meetsFloor(agent.ledger.agentInfo.version, floor)) {
      return { kind: "placeholder", modelId: OUTDATED_MODEL, text: OUTDATED_TEXT };
    }
    const handle = await agent.createSession();
    // A named agent pinning `active_model` would make every setModel below
    // confirm the pinned model instead (F10); reset it before probing.
    const pinnedAgentId = agentResetOptionId(handle.configOptions);
    if (pinnedAgentId !== null) {
      await agent.setConfigOption(pinnedAgentId, "default");
    }
    const modelOption = handle.configOptions?.find((option) => option.id === "model");
    const aliases = (modelOption?.options ?? []).map((choice) => choice.value);
    if (aliases.length === 0) {
      return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
    }
    // Group advertised ids by canonical model (alias and name collapse to
    // one published model), preserving advertisement order.
    const metadata = deps.metadata ?? readModelMetadata(vibeHome);
    const groups = new Map<string, { ids: string[]; meta: ModelMetadata | null }>();
    for (const alias of aliases) {
      const meta = metadata.byAnyId.get(alias) ?? null;
      const key = meta?.canonicalId ?? alias;
      const group = groups.get(key) ?? { ids: [], meta };
      group.ids.push(alias);
      groups.set(key, group);
    }

    // Levels a model's own choice carries in `_meta.thinking_levels` are
    // readable without switching to it; the switch-and-read-back loop below
    // is only the fallback for a runtime that names none.
    const levelsById = new Map<string, readonly string[]>();
    for (const choice of modelOption?.options ?? []) {
      if (choice.thinkingLevels !== undefined && choice.thinkingLevels.length > 0) {
        levelsById.set(choice.value, choice.thinkingLevels);
      }
    }

    // Default thinking level (F11, supersedes the D4 clamp probe): select
    // the model and read the level the snapshot DISPLAYS - the model's
    // catalog default. The snapshot never moves on thinking writes (they
    // persist per-model to shared config, which is what generation runs
    // at), so the snapshot cannot confirm or refute a level; it only
    // reliably names the default. All advertised levels are therefore
    // published unfiltered, and this only picks the default variant.
    //
    // The discovery session answers for every model: vibe-acp cold starts
    // dominate discovery, and later switches in one session do confirm
    // once a pinned agent is reset (F10). setModel throws unless the
    // response names the requested model, so a level is never read off
    // another model's snapshot.
    const defaultThinking = async (
      modelId: string,
      levels: readonly string[],
      selected: boolean,
    ): Promise<string | undefined> => {
      if (levels.length === 0) return undefined;
      try {
        if (!selected) await agent.setModel(modelId);
        const shown = displayedThinking(agent, levels);
        if (shown !== undefined) return shown;
      } catch {
        // Not confirmed on this session: a fresh one decides.
      }
      return probeDefaultThinking(modelId, levels);
    };

    // Fallback for a model the discovery session could not answer for: the
    // same read as the first switch of a fresh child's session.
    const probeDefaultThinking = async (
      modelId: string,
      levels: readonly string[],
    ): Promise<string | undefined> => {
      let probe: DiscoveryChild | null = null;
      try {
        probe = await spawnDiscoveryAgent(deps, ctx);
        const probeAgent = probe.agent;
        const handle = await probeAgent.createSession();
        const pinnedAgentId = agentResetOptionId(handle.configOptions);
        if (pinnedAgentId !== null) {
          await probeAgent.setConfigOption(pinnedAgentId, "default");
        }
        await probeAgent.setModel(modelId);
        return displayedThinking(probeAgent, levels);
      } catch (error) {
        // Teardown kills the child on purpose; only real failures are news.
        if (deps.signal?.aborted !== true) {
          deps.onWarning?.(
            `thinking default probe for ${modelId} failed (${error instanceof Error ? error.message : String(error)}); publishing its levels unprobed`,
          );
        }
        return undefined;
      } finally {
        await probe?.release();
      }
    };

    const models: DiscoveredModel[] = [];
    for (const group of groups.values()) {
      const preferred =
        group.meta !== null && group.ids.includes(group.meta.preferredId)
          ? group.meta.preferredId
          : (group.ids[0] as string);
      const ordered = [preferred, ...group.ids.filter((id) => id !== preferred)];
      const metaLevels = levelsById.get(preferred);
      if (metaLevels !== undefined) {
        const confirmed = await defaultThinking(preferred, metaLevels, false);
        models.push({
          id: preferred,
          thinking: [...metaLevels],
          aliases: [...group.ids],
          ...(confirmed === undefined ? {} : { confirmedThinking: confirmed }),
          ...(group.meta?.context === undefined ? {} : { context: group.meta.context }),
          ...(group.meta?.vision === undefined ? {} : { vision: group.meta.vision }),
        });
        continue;
      }
      const thinking = new Set<string>();
      let selectedId: string | null = null;
      for (const id of ordered) {
        try {
          await agent.setModel(id);
          selectedId = id;
        } catch {
          // An id the runtime will not switch to cannot serve calls; try the
          // group's other id (usually the same model under its other name).
          continue;
        }
        const activeOptions = agent.session.active?.configOptions;
        const thinkingId = thinkingOptionId(activeOptions);
        for (const level of
          activeOptions?.find((option) => option.id === thinkingId)
            ?.options?.map((choice) => choice.value) ?? []) {
          thinking.add(level);
        }
        break;
      }
      if (selectedId === null) continue;
      const levels = [...thinking];
      const confirmed = await defaultThinking(preferred, levels, selectedId === preferred);
      models.push({
        id: preferred,
        thinking: levels,
        aliases: [...group.ids],
        ...(confirmed === undefined ? {} : { confirmedThinking: confirmed }),
        ...(group.meta?.context === undefined ? {} : { context: group.meta.context }),
        ...(group.meta?.vision === undefined ? {} : { vision: group.meta.vision }),
      });
    }
    if (models.length === 0) {
      return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
    }
    const image = agent.ledger.raw.agentCapabilities?.promptCapabilities?.image === true;
    const version = agent.ledger.agentInfo.version;
    // An aborted run may be partial: never let it replace the cached catalogue.
    deps.signal?.throwIfAborted();
    if (deps.cachePath !== undefined) {
      writeCatalogCache(deps.cachePath, {
        v: CATALOG_CACHE_VERSION,
        fetchedAt: now(),
        key: cacheKey,
        version,
        image,
        models,
      });
    }
    return { kind: "ok", models, image, version };
  } catch (error) {
    onError?.(error);
    return { kind: "placeholder", modelId: NOT_INSTALLED_MODEL, text: NOT_INSTALLED_TEXT };
  } finally {
    await child?.release();
  }
}

/** Thinking level the active session's snapshot displays, when it is one of `levels`. */
function displayedThinking(agent: VibeAgent, levels: readonly string[]): string | undefined {
  const options = agent.session.active?.configOptions;
  const id = thinkingOptionId(options);
  const shown = options?.find((option) => option.id === id)?.value;
  return typeof shown === "string" && levels.includes(shown) ? shown : undefined;
}

function mtimeOf(path: string): number | undefined {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

function meetsFloor(version: string, floorText: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (match === null) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  const floorMatch = /^(\d+)\.(\d+)\.(\d+)/.exec(floorText.trim());
  const floor =
    floorMatch === null
      ? [3, 2, 0]
      : [Number(floorMatch[1]), Number(floorMatch[2]), Number(floorMatch[3])];
  for (let index = 0; index < 3; index += 1) {
    const actual = parts[index] ?? 0;
    const required = floor[index] ?? 0;
    if (actual !== required) return actual > required;
  }
  return true;
}
