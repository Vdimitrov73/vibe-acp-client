/**
 * Explicit provider catalogue cache refresh (`--refresh-catalog`).
 *
 * The OpenCode provider caches discovery results in
 * `<OpenCode config dir>/vibe-agent-catalog.json`. The cache key already
 * invalidates on binary/config.toml changes and schema upgrades; this command
 * removes the file so the next provider activation rebuilds it immediately.
 */

import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PROVIDER_CATALOG_CACHE_FILE = "vibe-agent-catalog.json";

/** OpenCode's global config directory (same resolution as the provider). */
export function opencodeConfigDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const explicit = env["OPENCODE_CONFIG_DIR"];
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  const xdg = env["XDG_CONFIG_HOME"];
  const base = xdg !== undefined && xdg.length > 0 ? resolve(xdg) : join(home, ".config");
  return join(base, "opencode");
}

export function providerCatalogCachePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  return join(opencodeConfigDir(env, home), PROVIDER_CATALOG_CACHE_FILE);
}

export interface RefreshCatalogResult {
  readonly cachePath: string;
  readonly removed: boolean;
  /** Set when the cache exists but could not be removed. */
  readonly error?: string;
}

export function refreshProviderCatalogCache(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly home?: string;
  readonly cachePath?: string;
} = {}): RefreshCatalogResult {
  const cachePath =
    options.cachePath ??
    providerCatalogCachePath(options.env ?? process.env, options.home ?? homedir());
  const existed = existsSync(cachePath);
  if (existed) {
    try {
      rmSync(cachePath, { force: true });
    } catch (error) {
      return {
        cachePath,
        removed: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return { cachePath, removed: existed };
}
