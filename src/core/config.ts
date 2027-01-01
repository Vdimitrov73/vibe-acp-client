/**
 * Config schema and defaults (docs/architecture.md 7.8).
 *
 * The schema fails closed: unknown keys are a validation error, not a warning,
 * and there is no value that turns an arbitrary permission request into an
 * automatic allow ("ask" is the only policy today).
 *
 * Nothing here touches the filesystem; src/config owns loading and saving.
 */

import { z } from "zod";
import { ConfigError } from "./errors.js";
import { LOG_LEVELS } from "./logging.js";

export const PERMISSION_POLICIES = ["ask"] as const;

export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];

export const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
/**
 * Inactivity window for session/prompt: the prompt fails only when no
 * session update arrives for this long. Streaming activity resets it, so
 * long turns are bounded by agent silence, not by total duration.
 */
export const DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 300_000;

export const appConfigSchema = z
  .object({
    exePath: z.string().trim().min(1).default("vibe-acp"),
    extraArgs: z.array(z.string()).default([]),
    permissionPolicy: z.enum(PERMISSION_POLICIES).default("ask"),
    logLevel: z.enum(LOG_LEVELS).default("info"),
    startupTimeoutMs: z.number().int().positive().default(DEFAULT_STARTUP_TIMEOUT_MS),
    requestTimeoutMs: z.number().int().positive().default(DEFAULT_REQUEST_TIMEOUT_MS),
    promptIdleTimeoutMs: z.number().int().positive().default(DEFAULT_PROMPT_IDLE_TIMEOUT_MS),
  })
  .strict();

export type AppConfig = z.infer<typeof appConfigSchema>;

/** Platform directories, always outside the Vibe home directory. */
export interface ConfigPaths {
  readonly configDir: string;
  readonly configFile: string;
  readonly logDir: string;
  readonly cacheDir: string;
}

/** Fresh defaults per call so callers cannot mutate a shared object. */
export function defaultAppConfig(): AppConfig {
  return appConfigSchema.parse({});
}

export const DEFAULT_APP_CONFIG: AppConfig = defaultAppConfig();

/**
 * Validates untrusted config (file or CLI overrides) and throws ConfigError with
 * the offending field paths. Used by src/config and by --check.
 */
export function parseAppConfig(candidate: unknown): AppConfig {
  const result = appConfigSchema.safeParse(candidate);
  if (!result.success) {
    const fields = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError("invalid configuration", { detail: fields, cause: result.error });
  }
  return result.data;
}
