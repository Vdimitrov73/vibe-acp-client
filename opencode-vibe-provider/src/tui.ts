/**
 * TUI entrypoint (Wave 4, v0.4.0): lightweight toast notifications only.
 *
 * The host loads this module through `exports["./tui"]` in its TUI process.
 * It stays pure Node ESM (no UI framework or Bun-only imports): the entry
 * isolates startup health checks from the server plugin, shows at most one
 * startup toast, and relays server-side provider warnings over the existing
 * provider RPC notice channel once per notice.
 *
 * Startup checks cover missing/outdated `vibe-acp` (via the shared
 * non-billable discovery) and ignored `vibe-agent.json` entries. Server
 * warnings that belong to those checks are suppressed during relay so a
 * startup problem is never toasted twice.
 */

import { homedir } from "node:os";
import {
  catalogCacheIdentity,
  discoverModels,
  NOT_INSTALLED_MODEL,
  type Discovery,
  type DiscoveryDeps,
} from "./discovery.js";
import { PROVIDER_RPC } from "./rpc.js";
import {
  catalogCachePath,
  readSettingsFile,
  resolveOptions,
  settingsPath,
} from "./settings.js";

export const TUI_PLUGIN_ID = "opencode-vibe-provider.tui";
export const TOAST_TITLE = "Vibe Agent";

type ToastVariant = "info" | "success" | "warning" | "error";

interface ToastOptions {
  readonly title?: string;
  readonly message: string;
  readonly variant?: ToastVariant;
  readonly duration?: number;
  readonly sessionID?: string;
}

interface TuiContextLike {
  readonly options?: unknown;
  readonly location?: { readonly directory?: unknown } | undefined;
  readonly client?: unknown;
  readonly data?: unknown;
  readonly ui?:
    | {
        readonly toast?: {
          show(options: ToastOptions): void;
        };
      }
    | undefined;
}

export interface TuiPluginDeps {
  /** Settings file override (tests); defaults to the config-dir file. */
  readonly settingsPath?: string;
  /** Catalogue cache override (tests). */
  readonly catalogCachePath?: string;
  /** Discovery override (tests); defaults to the shared non-billable discovery. */
  readonly discover?: (deps: DiscoveryDeps) => Promise<Discovery>;
  /** Project directory discovery runs in; defaults to ctx.location or cwd. */
  readonly projectDir?: string;
  /** Environment override for config paths (tests). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Home override for config paths (tests). */
  readonly home?: string;
  /** Clock for cache TTL decisions (tests). */
  readonly now?: () => number;
}

interface Notice {
  readonly level: "info" | "warning" | "error";
  readonly message: string;
}

interface RpcSurface {
  readonly pending?: (input?: unknown) => Promise<unknown> | unknown;
  readonly events?: {
    readonly on?: (
      name: string,
      handler: (payload: unknown) => void,
    ) => (() => void) | void;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function showToast(ctx: TuiContextLike, options: ToastOptions): void {
  try {
    ctx.ui?.toast?.show(options);
  } catch {
    // Losing the toast surface never breaks the TUI plugin.
  }
}

function normalizeNotice(payload: unknown): Notice | undefined {
  const outer = isRecord(payload) ? payload : undefined;
  const inner =
    outer !== undefined && isRecord(outer["data"]) ? outer["data"] : outer;
  if (inner === undefined) return undefined;
  const message = inner["message"];
  if (typeof message !== "string" || message.length === 0) return undefined;
  const rawLevel = inner["level"];
  const level: Notice["level"] =
    rawLevel === "error" || rawLevel === "warning" || rawLevel === "info"
      ? rawLevel
      : "warning";
  return { level, message: message.slice(0, 2000) };
}

function configWarningMessage(warnings: readonly string[], file: string): string {
  const shown = warnings.slice(0, 6);
  const more = warnings.length > shown.length ? ` (+${warnings.length - shown.length} more)` : "";
  return (
    `Fix or remove the ignored entries in ${file} (vibe-agent.json), then restart OpenCode: ` +
    `${shown.join("; ")}${more}`
  );
}

/**
 * Startup-owned warnings are reported by the TUI's own startup check, not
 * relayed again from the server's notice replay. Keep this narrow: spend and
 * bridge warnings must still come through the relay.
 */
function isStartupOwnedNotice(message: string, known: ReadonlySet<string>): boolean {
  if (known.has(message)) return true;
  if (
    /(?:unknown key "[^"]*" is ignored|is too large and is ignored|is not valid JSON and is ignored|must hold a JSON object and is ignored|could not be read; all its settings are ignored|" must be .* and is ignored|plugin option "[^"]*" is ignored; set it in)/i.test(
      message,
    )
  ) {
    return true;
  }
  if (
    message.includes("uv tool install mistral-vibe") ||
    message.includes("uv tool upgrade mistral-vibe") ||
    /(?:vibe-acp|Mistral Vibe).*?(?:was not found|could not start|older than the minimum supported version)/i.test(
      message,
    )
  ) {
    return true;
  }
  return false;
}

function rpcSurfaceOf(ctx: TuiContextLike): RpcSurface | undefined {
  const client = isRecord(ctx.client) ? ctx.client : undefined;
  const raw = client?.["rpc"];
  if (raw === undefined) return undefined;
  try {
    const value =
      typeof raw === "function"
        ? (raw as (definition: unknown) => unknown)(PROVIDER_RPC)
        : raw;
    return isRecord(value) ? (value as unknown as RpcSurface) : undefined;
  } catch {
    return undefined;
  }
}

function dataSubscriptionOf(
  ctx: TuiContextLike,
  handler: (payload: unknown) => void,
): (() => void) | undefined {
  const data = isRecord(ctx.data) ? ctx.data : undefined;
  const on = data?.["on"];
  if (typeof on !== "function") return undefined;
  try {
    const off = (on as (type: string, callback: (event: unknown) => void) => unknown)(
      `rpc.${PROVIDER_RPC.id}.notice`,
      handler,
    );
    return typeof off === "function" ? (off as () => void) : undefined;
  } catch {
    return undefined;
  }
}

const PROVIDER_PACKAGE_NAME = "opencode-vibe-provider";

function isProviderPackageSpec(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const spec = value.trim().replace(/[\\/]+$/, "");
  if (spec.length === 0) return false;
  if (spec.includes("::path:")) {
    const pathPart = spec.slice(spec.lastIndexOf("::path:") + "::path:".length);
    const segments = pathPart.split(/[\\/]/).filter((segment) => segment.length > 0);
    return segments[segments.length - 1] === PROVIDER_PACKAGE_NAME;
  }
  if (spec.startsWith("@")) return false;
  if (spec.includes("/") || spec.includes("\\")) {
    const segments = spec.split(/[\\/]/).filter((segment) => segment.length > 0);
    return segments[segments.length - 1] === PROVIDER_PACKAGE_NAME;
  }
  const at = spec.indexOf("@");
  const name = at === -1 ? spec : spec.slice(0, at);
  return name === PROVIDER_PACKAGE_NAME;
}

function optionsFromConfigEntries(entries: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(entries)) return undefined;
  let merged: Record<string, unknown> | undefined;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const info = isRecord(entry["info"]) ? entry["info"] : undefined;
    const plugins = info?.["plugins"];
    if (!Array.isArray(plugins)) continue;
    for (const plugin of plugins) {
      if (!isRecord(plugin) || !isProviderPackageSpec(plugin["package"])) continue;
      const options = plugin["options"];
      if (!isRecord(options)) continue;
      merged = { ...(merged ?? {}), ...options };
    }
  }
  return merged;
}

/**
 * OpenCode 2.x currently drops project-config plugin options before invoking
 * a TUI plugin's setup (context.options is {}), while the server plugin gets
 * them. When the direct context options are empty, read the resolved config
 * documents from the TUI client API and extract this package's options.
 */
async function pluginOptionsOf(
  ctx: TuiContextLike,
  projectDir: string,
): Promise<Record<string, unknown>> {
  const direct = isRecord(ctx.options) ? ctx.options : {};
  if (Object.keys(direct).length > 0) return direct;

  const client = isRecord(ctx.client) ? ctx.client : undefined;
  const config = client !== undefined && isRecord(client["config"]) ? client["config"] : undefined;
  const get = config?.["get"];
  if (typeof get === "function") {
    try {
      const input =
        projectDir.length > 0 ? { location: { directory: projectDir } } : undefined;
      const entries = await (get as (input?: unknown) => unknown).call(config, input);
      const found = optionsFromConfigEntries(entries);
      if (found !== undefined) return found;
    } catch {
      // Fall back to the TUI data cache or no options.
    }
  }

  const data = isRecord(ctx.data) ? ctx.data : undefined;
  const location = data !== undefined && isRecord(data["location"]) ? data["location"] : undefined;
  const cachedConfig =
    location !== undefined && isRecord(location["config"]) ? location["config"] : undefined;
  const list = cachedConfig?.["list"];
  if (typeof list === "function") {
    try {
      const entries = (list as (location?: unknown) => unknown).call(
        cachedConfig,
        isRecord(ctx.location) ? ctx.location : undefined,
      );
      const found = optionsFromConfigEntries(entries);
      if (found !== undefined) return found;
    } catch {
      // No cached config available.
    }
  }
  return direct;
}

export function createTuiPlugin(deps: TuiPluginDeps = {}) {
  return {
    id: TUI_PLUGIN_ID,
    async setup(ctx: TuiContextLike) {
      const env = deps.env ?? process.env;
      const home = deps.home ?? homedir();
      const file = deps.settingsPath ?? settingsPath(env, home);
      const fileResult = readSettingsFile(file);
      const projectDir =
        deps.projectDir ??
        (typeof ctx.location?.directory === "string"
          ? ctx.location.directory
          : process.cwd());
      const shown = new Set<string>();
      let startupWarnings = new Set<string>(fileResult.warnings);
      let disposed = false;
      // Kills this process's discovery children when the plugin is disposed.
      const discoveryAbort = new AbortController();

      const relay = (payload: unknown): void => {
        if (disposed) return;
        const notice = normalizeNotice(payload);
        if (notice === undefined) return;
        if (isStartupOwnedNotice(notice.message, startupWarnings)) return;
        const key = `${notice.level}\u0000${notice.message}`;
        if (shown.has(key)) return;
        shown.add(key);
        showToast(ctx, {
          title: TOAST_TITLE,
          message: notice.message,
          variant: notice.level,
        });
      };

      let unsubscribe: (() => void) | undefined;
      let rpc: RpcSurface | undefined;
      try {
        rpc = rpcSurfaceOf(ctx);
        if (rpc?.events !== undefined && typeof rpc.events.on === "function") {
          const off = rpc.events.on("notice", relay);
          if (typeof off === "function") unsubscribe = off;
        } else {
          unsubscribe = dataSubscriptionOf(ctx, relay);
        }
      } catch {
        // Relay is best-effort; startup checks still run.
      }

      // Discovery can spawn an external binary and block for a long time;
      // keep it off the setup() path so the TUI can paint immediately.
      const background = (async (): Promise<void> => {
        try {
          const pluginOptions = await pluginOptionsOf(ctx, projectDir);
          if (disposed) return;
          const resolved = resolveOptions(pluginOptions, fileResult.settings, file);
          const configWarnings = [...fileResult.warnings, ...resolved.warnings];
          const options = resolved.options;
          let discovery: Discovery;
          try {
            const discover = deps.discover ?? discoverModels;
            discovery = await discover({
              projectDir,
              ...(options.binary === undefined ? {} : { executablePath: options.binary }),
              ...(options.args === undefined ? {} : { agentArgs: options.args }),
              ...(options.minVersion === undefined ? {} : { minVersion: options.minVersion }),
              cachePath: deps.catalogCachePath ?? catalogCachePath(env, home),
              ...(await catalogCacheIdentity(options.binary)),
              startupTimeoutMs: options.startupTimeoutMs,
              signal: discoveryAbort.signal,
              ...(deps.now === undefined ? {} : { now: deps.now }),
            });
          } catch (error) {
            discovery = {
              kind: "placeholder",
              modelId: NOT_INSTALLED_MODEL,
              text:
                `Mistral Vibe (vibe-acp) could not be started (${errorText(error)}). Install it with ` +
                "`uv tool install mistral-vibe`, sign in once with `vibe --setup`, then restart OpenCode.",
            };
          }
          if (disposed) return;
          const configText =
            configWarnings.length > 0 ? configWarningMessage(configWarnings, file) : undefined;
          if (discovery.kind === "placeholder") {
            const missing = discovery.modelId === NOT_INSTALLED_MODEL;
            showToast(ctx, {
              title: TOAST_TITLE,
              message:
                configText === undefined ? discovery.text : `${discovery.text}\n${configText}`,
              variant: missing ? "error" : "warning",
            });
          } else if (configText !== undefined) {
            showToast(ctx, {
              title: TOAST_TITLE,
              message: configText,
              variant: "warning",
            });
          }
          const nextStartupWarnings = new Set<string>(configWarnings);
          if (discovery.kind === "placeholder") nextStartupWarnings.add(discovery.text);
          startupWarnings = nextStartupWarnings;
          if (disposed) return;
          if (typeof rpc?.pending === "function") {
            try {
              const answer = await rpc.pending({});
              const notices = isRecord(answer) && Array.isArray(answer["notices"])
                ? answer["notices"]
                : [];
              for (const notice of notices) relay(notice);
            } catch {
              // The server may not have registered the RPC yet; live events still work.
            }
          }
        } catch {
          // Diagnostics are best-effort and never break the TUI.
        }
      })();
      void background.catch(() => undefined);

      return async () => {
        disposed = true;
        discoveryAbort.abort();
        try {
          unsubscribe?.();
        } catch {
          // Cleanup never throws into the host.
        }
      };
    },
  };
}

export default createTuiPlugin();
