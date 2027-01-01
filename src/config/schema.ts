/**
 * Client config file schema (task T17, docs/architecture.md 7.8).
 *
 * The canonical schema lives in src/core/config.ts (exePath, extraArgs,
 * permissionPolicy, logLevel, timeouts); this module adds an optional project
 * directory, which the CLI accepts but does not apply. Everything else is
 * inherited verbatim, including strict mode, so unknown keys stay a hard
 * validation error. Legacy `tuiMode`/`theme` keys (interactive TUI removed)
 * are accepted and ignored so older config files keep loading.
 */

import { z } from "zod";
import { appConfigSchema } from "../core/config.js";
import { ConfigError } from "../core/errors.js";

export const clientConfigSchema = appConfigSchema
  .extend({
    /** Accepted but not applied: the CLI runs in its argument or the cwd. */
    projectDir: z.string().trim().min(1).optional(),
  })
  .strict();

export type ClientConfig = z.infer<typeof clientConfigSchema>;

/** Keys tracked by ConfigManager.origins. */
export const CLIENT_CONFIG_KEYS = [
  "exePath",
  "extraArgs",
  "permissionPolicy",
  "logLevel",
  "startupTimeoutMs",
  "requestTimeoutMs",
  "promptIdleTimeoutMs",
  "projectDir",
] as const satisfies readonly (keyof ClientConfig)[];

export type ClientConfigKey = (typeof CLIENT_CONFIG_KEYS)[number];

export type ConfigOrigin = "default" | "file" | "cli";

/** Fresh defaults per call; projectDir stays absent unless configured. */
export function defaultClientConfig(): ClientConfig {
  return clientConfigSchema.parse({});
}

/** Validates untrusted file/override input, throwing ConfigError with field paths. */
export function parseClientConfig(candidate: unknown): ClientConfig {
  // Back-compat: legacy `tuiMode`/`theme` keys are dropped, not errors.
  const stripped =
    candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
      ? { ...(candidate as Record<string, unknown>) }
      : candidate;
  if (stripped !== candidate) {
    delete (stripped as Record<string, unknown>).tuiMode;
    delete (stripped as Record<string, unknown>).theme;
  }
  const result = clientConfigSchema.safeParse(stripped);
  if (!result.success) {
    const fields = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError("invalid configuration", { detail: fields, cause: result.error });
  }
  return result.data;
}
