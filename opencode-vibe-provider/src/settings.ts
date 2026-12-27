/**
 * Plugin configuration file (Phase 1, R10), adapted from
 * PVLPM/opencode-vibe-agent `src/settings.ts` (MIT License; see NOTICE).
 *
 * The plugin owns one file, `vibe-agent.json`, in OpenCode's global config
 * directory (`OPENCODE_CONFIG_DIR`, else `XDG_CONFIG_HOME/opencode`, else
 * `~/.config/opencode`). The file wins over plugin options for shared keys.
 * A small set of keys is file-only and is refused (with a warning naming the
 * file) when it appears in plugin options, because a cloned project's
 * `opencode.json` must not choose what gets executed, relax containment,
 * spend money, enable the host-tools bridge, or silently override the user's
 * effort defaults: `binary`, `args`, `bridgeBinary`, `containment`,
 * `allowPayg`, `thinking`, `thinkingByModel`, `hostTools`.
 * Decoding never throws: an unreadable file,
 * an unknown key, or a value that does not fit its key is ignored with one
 * warning naming what was left out; the rest still applies.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { opencodeConfigOf } from "./instructions.js";

export const SETTINGS_FILE = "vibe-agent.json";
export const CATALOG_CACHE_FILE = "vibe-agent-catalog.json";
export const DEFAULT_PRESTART = true;
export const DEFAULT_IDLE_TIMEOUT_MINUTES = 5;
export const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
const MAX_SETTINGS_BYTES = 256 * 1024;

const SHARED_KEYS = [
  "prestart",
  "idleTimeout",
  "minVersion",
  "idleTimeoutMinutes",
  "concurrency",
  "startupTimeoutMs",
  "promptIdleTimeoutMs",
  "elicitationUnseenGraceMs",
  "elicitationTransport",
] as const;
const FILE_ONLY_KEYS = [
  "binary",
  "args",
  "bridgeBinary",
  "containment",
  "allowPayg",
  "thinking",
  "thinkingByModel",
  "hostTools",
] as const;
const ALL_KEYS: ReadonlySet<string> = new Set([...SHARED_KEYS, ...FILE_ONLY_KEYS]);

export interface FileSettings {
  readonly binary?: string;
  readonly args?: readonly string[];
  readonly bridgeBinary?: string;
  readonly hostTools?: readonly string[] | null;
  readonly prestart?: boolean;
  readonly idleTimeout?: number | false;
  readonly minVersion?: string | null;
  readonly idleTimeoutMinutes?: number | false;
  readonly concurrency?: number;
  readonly startupTimeoutMs?: number;
  readonly promptIdleTimeoutMs?: number;
  readonly elicitationUnseenGraceMs?: number;
  readonly elicitationTransport?: "loopback" | "plugin";
  readonly containment?: string;
  readonly allowPayg?: boolean;
  readonly thinking?: string | null;
  readonly thinkingByModel?: Readonly<Record<string, string | null>>;
}

export interface ResolvedOptions {
  readonly binary?: string;
  readonly args?: readonly string[];
  readonly bridgeBinary?: string;
  readonly prestart: boolean;
  readonly idleTimeout: number | false;
  readonly minVersion?: string | null;
  readonly idleTimeoutMs: number;
  readonly concurrency: number;
  /** Spawn + ACP initialize budget forwarded to the facade (default: 45 s). */
  readonly startupTimeoutMs: number;
  /** Prompt inactivity window forwarded to the facade (default: facade's 300 s). */
  readonly promptIdleTimeoutMs?: number;
  /** Unseen-form grace before elicitation cancels (default: bridge's 120 s). */
  readonly elicitationUnseenGraceMs?: number;
  /** Elicitation transport: loopback HTTP (default, live-visible) or plugin fallback. */
  readonly elicitationTransport?: "loopback" | "plugin";
  readonly containment?: string;
  readonly allowPayg?: boolean;
  readonly thinking?: string | null;
  readonly thinkingByModel?: Readonly<Record<string, string | null>>;
  readonly hostTools?: readonly string[] | null;
}

export function settingsPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  return join(opencodeConfigOf(env, home), SETTINGS_FILE);
}

export function catalogCachePath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  return join(opencodeConfigOf(env, home), CATALOG_CACHE_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isExistingAbsoluteFile(path: string): boolean {
  if (!isAbsolute(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Decodes one settings-shaped record; collects one warning per bad entry. */
function decodeSettings(
  record: Record<string, unknown>,
  source: string,
  warnings: string[],
): FileSettings {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (!ALL_KEYS.has(key)) warnings.push(`${source}: unknown key "${key}" is ignored`);
  }
  const binary = record["binary"];
  if (binary !== undefined) {
    if (nonEmptyString(binary) !== undefined) out["binary"] = binary;
    else warnings.push(`${source}: "binary" must be a non-empty string and is ignored`);
  }
  const args = record["args"];
  if (args !== undefined) {
    if (Array.isArray(args) && args.every((a) => typeof a === "string" && a.length > 0)) {
      out["args"] = [...args];
    } else {
      warnings.push(`${source}: "args" must be an array of non-empty strings and is ignored`);
    }
  }
  const bridgeBinary = record["bridgeBinary"];
  if (bridgeBinary !== undefined) {
    if (nonEmptyString(bridgeBinary) !== undefined) out["bridgeBinary"] = bridgeBinary;
    else warnings.push(`${source}: "bridgeBinary" must be a non-empty string and is ignored`);
  }
  const prestart = record["prestart"];
  if (prestart !== undefined) {
    if (typeof prestart === "boolean") out["prestart"] = prestart;
    else warnings.push(`${source}: "prestart" must be a boolean and is ignored`);
  }
  const idleTimeout = record["idleTimeout"];
  if (idleTimeout !== undefined) {
    if (
      idleTimeout === false ||
      (typeof idleTimeout === "number" && Number.isFinite(idleTimeout) && idleTimeout >= 0)
    ) {
      out["idleTimeout"] = idleTimeout;
    } else {
      warnings.push(
        `${source}: "idleTimeout" must be a positive number of minutes, 0, or false and is ignored`,
      );
    }
  }
  const minVersion = record["minVersion"];
  if (minVersion !== undefined) {
    if (minVersion === null || typeof minVersion === "string") out["minVersion"] = minVersion;
    else warnings.push(`${source}: "minVersion" must be a string or null and is ignored`);
  }
  const idle = record["idleTimeoutMinutes"];
  if (idle !== undefined) {
    if (idle === false || (typeof idle === "number" && Number.isFinite(idle) && idle >= 0)) {
      out["idleTimeoutMinutes"] = idle;
    } else {
      warnings.push(
        `${source}: "idleTimeoutMinutes" must be a positive number of minutes, 0, or false and is ignored`,
      );
    }
  }
  const concurrency = record["concurrency"];
  if (concurrency !== undefined) {
    if (typeof concurrency === "number" && Number.isInteger(concurrency) && concurrency >= 1) {
      out["concurrency"] = concurrency;
    } else {
      warnings.push(`${source}: "concurrency" must be a positive integer and is ignored`);
    }
  }
  const startupTimeout = record["startupTimeoutMs"];
  if (startupTimeout !== undefined) {
    if (
      typeof startupTimeout === "number" &&
      Number.isInteger(startupTimeout) &&
      startupTimeout >= 1
    ) {
      out["startupTimeoutMs"] = startupTimeout;
    } else {
      warnings.push(`${source}: "startupTimeoutMs" must be a positive integer and is ignored`);
    }
  }
  const promptIdle = record["promptIdleTimeoutMs"];
  if (promptIdle !== undefined) {
    if (typeof promptIdle === "number" && Number.isInteger(promptIdle) && promptIdle >= 1) {
      out["promptIdleTimeoutMs"] = promptIdle;
    } else {
      warnings.push(`${source}: "promptIdleTimeoutMs" must be a positive integer and is ignored`);
    }
  }
  const grace = record["elicitationUnseenGraceMs"];
  if (grace !== undefined) {
    if (typeof grace === "number" && Number.isInteger(grace) && grace >= 1) {
      out["elicitationUnseenGraceMs"] = grace;
    } else {
      warnings.push(
        `${source}: "elicitationUnseenGraceMs" must be a positive integer and is ignored`,
      );
    }
  }
  const transport = record["elicitationTransport"];
  if (transport !== undefined) {
    if (transport === "loopback" || transport === "plugin") {
      out["elicitationTransport"] = transport;
    } else {
      warnings.push(
        `${source}: "elicitationTransport" must be "loopback" or "plugin" and is ignored`,
      );
    }
  }
  const containment = record["containment"];
  if (containment !== undefined) {
    if (containment === "job" || containment === "taskkill") out["containment"] = containment;
    else warnings.push(`${source}: "containment" must be "job" or "taskkill" and is ignored`);
  }
  const allowPayg = record["allowPayg"];
  if (allowPayg !== undefined) {
    if (typeof allowPayg === "boolean") out["allowPayg"] = allowPayg;
    else warnings.push(`${source}: "allowPayg" must be a boolean and is ignored`);
  }
  const thinking = record["thinking"];
  if (thinking !== undefined) {
    if (thinking === null || nonEmptyString(thinking) !== undefined) out["thinking"] = thinking;
    else warnings.push(`${source}: "thinking" must be a non-empty string or null and is ignored`);
  }
  const byModel = record["thinkingByModel"];
  if (byModel !== undefined) {
    if (
      isRecord(byModel) &&
      Object.values(byModel).every((v) => v === null || nonEmptyString(v) !== undefined)
    ) {
      out["thinkingByModel"] = { ...byModel };
    } else {
      warnings.push(
        `${source}: "thinkingByModel" must map model ids to level names or null and is refused whole`,
      );
    }
  }
  const hostTools = record["hostTools"];
  if (hostTools !== undefined) {
    if (
      hostTools === null ||
      (Array.isArray(hostTools) && hostTools.every((v) => nonEmptyString(v) !== undefined))
    ) {
      out["hostTools"] = hostTools === null ? null : [...hostTools];
    } else {
      warnings.push(`${source}: "hostTools" must be null or an array of names and is ignored`);
    }
  }
  return out as FileSettings;
}

/** Reads `vibe-agent.json`; a missing file is defaults and says nothing. */
export function readSettingsFile(
  path: string = settingsPath(),
): { readonly settings: FileSettings; readonly warnings: string[] } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { readonly code?: unknown }).code === "ENOENT") {
      return { settings: {}, warnings: [] };
    }
    return {
      settings: {},
      warnings: [`${path} could not be read; all its settings are ignored`],
    };
  }
  if (text.length > MAX_SETTINGS_BYTES) {
    return { settings: {}, warnings: [`${path} is too large and is ignored`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return { settings: {}, warnings: [`${path} is not valid JSON and is ignored`] };
  }
  if (!isRecord(parsed)) {
    return { settings: {}, warnings: [`${path} must hold a JSON object and is ignored`] };
  }
  const warnings: string[] = [];
  return { settings: decodeSettings(parsed, path, warnings), warnings };
}

/**
 * Merges plugin options under the settings file. File-only keys arriving
 * via plugin options are refused with a warning naming the file. Never
 * throws; every ignored entry produces exactly one warning.
 */
export function resolveOptions(
  rawPluginOptions: unknown,
  file: FileSettings,
  filePath: string = settingsPath(),
): { readonly options: ResolvedOptions; readonly warnings: string[] } {
  const warnings: string[] = [];
  const pluginRecord = isRecord(rawPluginOptions) ? rawPluginOptions : {};
  const namedFile = filePath.includes(SETTINGS_FILE)
    ? filePath
    : `${filePath} (${SETTINGS_FILE})`;
  for (const key of FILE_ONLY_KEYS) {
    if (pluginRecord[key] !== undefined) {
      warnings.push(
        `plugin option "${key}" is ignored; set it in ${namedFile} instead`,
      );
    }
  }
  const plugin = decodeSettings(
    Object.fromEntries(
      Object.entries(pluginRecord).filter(([key]) => !FILE_ONLY_KEYS.includes(key as never)),
    ),
    "plugin options",
    warnings,
  );
  const pick = <T,>(fromFile: T | undefined, fromPlugin: T | undefined): T | undefined =>
    fromFile !== undefined ? fromFile : fromPlugin;

  const binary = file.binary;
  if (binary !== undefined && !isExistingAbsoluteFile(binary)) {
    warnings.push(`option "binary" (${binary}) is not an existing absolute file and is ignored`);
  }
  const fileIdle = file.idleTimeout !== undefined ? file.idleTimeout : file.idleTimeoutMinutes;
  const pluginIdle =
    plugin.idleTimeout !== undefined ? plugin.idleTimeout : plugin.idleTimeoutMinutes;
  const idle = pick(fileIdle, pluginIdle) ?? DEFAULT_IDLE_TIMEOUT_MINUTES;
  const prestart = pick(file.prestart, plugin.prestart) ?? DEFAULT_PRESTART;
  const hostTools = pick(file.hostTools, plugin.hostTools);
  const idleTimeoutMs =
    idle === false || idle === 0 ? 0 : Math.floor(idle * 60_000);
  return {
    options: {
      ...(binary !== undefined && isExistingAbsoluteFile(binary) ? { binary } : {}),
      ...(file.args === undefined ? {} : { args: file.args }),
      ...(file.bridgeBinary === undefined ? {} : { bridgeBinary: file.bridgeBinary }),
      prestart,
      idleTimeout: idle,
      idleTimeoutMs,
      ...pick(file.minVersion, plugin.minVersion) !== undefined
        ? { minVersion: pick(file.minVersion, plugin.minVersion) }
        : {},
      concurrency: pick(file.concurrency, plugin.concurrency) ?? 2,
      startupTimeoutMs:
        pick(file.startupTimeoutMs, plugin.startupTimeoutMs) ?? DEFAULT_STARTUP_TIMEOUT_MS,
      ...pick(file.promptIdleTimeoutMs, plugin.promptIdleTimeoutMs) !== undefined
        ? { promptIdleTimeoutMs: pick(file.promptIdleTimeoutMs, plugin.promptIdleTimeoutMs) }
        : {},
      ...pick(file.elicitationUnseenGraceMs, plugin.elicitationUnseenGraceMs) !== undefined
        ? {
            elicitationUnseenGraceMs: pick(
              file.elicitationUnseenGraceMs,
              plugin.elicitationUnseenGraceMs,
            ),
          }
        : {},
      ...pick(file.elicitationTransport, plugin.elicitationTransport) !== undefined
        ? {
            elicitationTransport: pick(file.elicitationTransport, plugin.elicitationTransport),
          }
        : {},
      ...(file.containment === undefined ? {} : { containment: file.containment }),
      ...(file.allowPayg === undefined ? {} : { allowPayg: file.allowPayg }),
      ...(file.thinking === undefined ? {} : { thinking: file.thinking }),
      ...(file.thinkingByModel === undefined ? {} : { thinkingByModel: file.thinkingByModel }),
      ...(hostTools === undefined ? {} : { hostTools }),
    },
    warnings,
  };
}
