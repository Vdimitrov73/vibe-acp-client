/**
 * Child environment construction (docs/architecture.md 9.3).
 *
 * The agent inherits only what it needs to run: HOME/PATH plus the platform
 * shims Windows requires to launch a process. Arbitrary parent variables are
 * dropped so secrets never leak into the child implicitly. VIBE_HOME passes
 * when it names one absolute directory, so the agent and anything that reads
 * its model metadata use the same Vibe home. Callers may add explicit
 * overrides (for example a configured proxy) through SpawnOptions.
 */

import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { Platform } from "../core/process.js";
import { currentPlatform } from "./platform.js";

const POSIX_KEYS = [
  "HOME",
  "PATH",
  "SHELL",
  "TERM",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
] as const;

const WINDOWS_KEYS = [
  "HOME",
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "SYSTEMDRIVE",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "USERNAME",
] as const;

const EMPTY_OVERRIDES: Readonly<Record<string, string | undefined>> = {};

export interface ChildEnvOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: Platform;
}

/**
 * The Vibe home a spawned agent uses: VIBE_HOME when it is usable, else
 * `<home>/.vibe`. `buildChildEnv` applies the same rule to the child.
 */
export function vibeHomeDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  platform: Platform = currentPlatform(),
): string {
  const paths = platform === "win32" ? win32 : posix;
  return vibeHomeOverride(env["VIBE_HOME"], home, platform) ?? paths.join(home, ".vibe");
}

/**
 * VIBE_HOME as an absolute path, with a leading `~` expanded as Vibe does.
 * A relative value is ignored: Vibe would resolve it against each child's own
 * working directory, so it does not name one home.
 */
function vibeHomeOverride(
  value: string | undefined,
  home: string,
  platform: Platform,
): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const paths = platform === "win32" ? win32 : posix;
  const homeRelative =
    value === "~" ||
    value.startsWith("~/") ||
    (platform === "win32" && value.startsWith("~\\"));
  const expanded = homeRelative ? paths.join(home, value.slice(1)) : value;
  return paths.isAbsolute(expanded) ? paths.resolve(expanded) : undefined;
}

/**
 * Builds the child env: allowlisted parent keys, then explicit overrides.
 * An override with value `undefined` removes the variable.
 */
export function buildChildEnv(
  overrides: Readonly<Record<string, string | undefined>> = EMPTY_OVERRIDES,
  options: ChildEnvOptions = {},
): Record<string, string> {
  const source = options.env ?? process.env;
  const platform = options.platform ?? currentPlatform();
  const result: Record<string, string> = {};

  if (platform === "win32") {
    // Windows environment variable names are case-insensitive; `process.env`
    // preserves whatever case the parent used (often "Path").
    const lowered = new Map<string, string>();
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === "string") lowered.set(key.toUpperCase(), value);
    }
    for (const key of WINDOWS_KEYS) {
      const value = lowered.get(key);
      if (value !== undefined && value.length > 0) result[key] = value;
    }
    const vibeHome = vibeHomeOverride(
      lowered.get("VIBE_HOME"),
      lowered.get("USERPROFILE") ?? homedir(),
      platform,
    );
    if (vibeHome !== undefined) result["VIBE_HOME"] = vibeHome;
    for (const [key, value] of Object.entries(overrides)) {
      removeCaseInsensitive(result, key);
      if (value !== undefined) result[key] = value;
    }
    return result;
  }

  for (const key of POSIX_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) result[key] = value;
  }
  const vibeHome = vibeHomeOverride(source["VIBE_HOME"], source["HOME"] ?? homedir(), platform);
  if (vibeHome !== undefined) result["VIBE_HOME"] = vibeHome;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result;
}

function removeCaseInsensitive(target: Record<string, string>, key: string): void {
  const upper = key.toUpperCase();
  for (const existing of Object.keys(target)) {
    if (existing.toUpperCase() === upper) delete target[existing];
  }
}
