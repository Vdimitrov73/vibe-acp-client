/**
 * Typed argv parsing for the CLI (docs/architecture.md 7.11).
 *
 * The parser has no dependencies and never guesses: an unknown option, a
 * missing option value or a second positional argument is a UsageError (exit
 * code 2). `projectDir` defaults to the caller's cwd and is resolved to an
 * absolute realpath before any process is spawned.
 *
 * Executable override precedence is flag > env > config; this module only
 * reports the flag/env half, and main.ts folds it into the config override.
 */

import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { UsageError } from "../core/errors.js";

/** Environment override for the vibe-acp executable (docs/architecture.md 7.8). */
export const ENV_EXE = "VIBE_ACP_CLIENT_VIBE_ACP";

export const TOOL_NAME = "vibe-acp-client";

export type CliMode = "interactive" | "check" | "refresh-catalog";

/** Result of the pure parse phase; the project dir is still unresolved. */
export interface ParsedArgs {
  readonly projectDirInput: string | null;
  readonly mode: CliMode;
  readonly exePathOverride: string | null;
  /** Everything after `--`, passed verbatim to the agent argv. */
  readonly agentArgs: readonly string[];
  readonly help: boolean;
  readonly version: boolean;
}

export interface CliOptions {
  /** Absolute realpath of the project directory. */
  readonly projectDir: string;
  readonly mode: CliMode;
  readonly exePathOverride?: string;
  readonly agentArgs: readonly string[];
  readonly help: boolean;
  readonly version: boolean;
}

export interface ParseArgsDeps {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Pure flag parse. Throws UsageError for unknown options, missing values and
 * extra positionals; performs no filesystem access.
 */
export function parseArgv(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedArgs {
  let projectDirInput: string | null = null;
  let check = false;
  let refreshCatalog = false;
  let help = false;
  let version = false;
  let flagExe: string | null = null;
  const agentArgs: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) break;

    if (token === "--") {
      // Everything after the delimiter belongs to the agent, never to us.
      agentArgs.push(...argv.slice(index + 1));
      break;
    }

    if (token === "--check") {
      check = true;
      continue;
    }
    if (token === "--refresh-catalog") {
      refreshCatalog = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--version" || token === "-V") {
      version = true;
      continue;
    }
    if (token === "--vibe-acp" || token.startsWith("--vibe-acp=")) {
      const inline = token.startsWith("--vibe-acp=") ? token.slice("--vibe-acp=".length) : null;
      let value: string | undefined;
      if (inline !== null) {
        value = inline;
      } else {
        index += 1;
        value = argv[index];
      }
      if (value === undefined || value.trim().length === 0) {
        throw new UsageError("--vibe-acp requires a non-empty executable path");
      }
      if (inline === null && value.startsWith("-")) {
        throw new UsageError(`--vibe-acp requires a path, got option '${value}'`);
      }
      flagExe = value.trim();
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      throw new UsageError(`unknown option '${token}'`);
    }

    if (projectDirInput !== null) {
      throw new UsageError(`unexpected argument '${token}' (projectDir already set to '${projectDirInput}')`);
    }
    projectDirInput = token;
  }

  if (check && refreshCatalog) {
    throw new UsageError("--check and --refresh-catalog cannot be combined; run them separately");
  }

  const envExe = env[ENV_EXE]?.trim() ?? "";
  const exePathOverride = flagExe ?? (envExe.length > 0 ? envExe : null);

  return {
    projectDirInput,
    mode: refreshCatalog ? "refresh-catalog" : check ? "check" : "interactive",
    exePathOverride,
    agentArgs,
    help,
    version,
  };
}

/**
 * Full parse: flags plus absolute realpath resolution of the project
 * directory. Help/version short-circuit the filesystem check so `--help` works
 * even when the cwd argument was not meant to be opened.
 */
export async function parseArgs(
  argv: readonly string[],
  deps: ParseArgsDeps = {},
): Promise<CliOptions> {
  const parsed = parseArgv(argv, deps.env ?? process.env);
  const cwd = deps.cwd ?? process.cwd();
  const { projectDirInput, ...rest } = parsed;
  const exePathOverride = parsed.exePathOverride ?? undefined;

  if (parsed.help || parsed.version || parsed.mode === "refresh-catalog") {
    return { ...rest, projectDir: resolve(cwd), exePathOverride };
  }

  const absolute = resolve(cwd, projectDirInput ?? ".");
  let resolved: string;
  try {
    resolved = await realpath(absolute);
  } catch {
    throw new UsageError(`project directory does not exist: ${absolute}`);
  }

  let isDirectory = false;
  try {
    isDirectory = (await stat(resolved)).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw new UsageError(`project directory is not a directory: ${absolute}`);
  }

  return { ...rest, projectDir: resolved, exePathOverride };
}

export function usageText(version: string): string {
  return [
    `${TOOL_NAME} ${version}`.trim(),
    "Headless diagnostic client for the official Mistral Vibe harness (vibe-acp).",
    "The interactive terminal UI was removed; --check is the remaining mode.",
    "For interactive model sessions use an embedding provider plugin (for example opencode-vibe-provider).",
    "",
    "Usage:",
    `  ${TOOL_NAME} [projectDir] [options]`,
    "",
    "Arguments:",
    "  projectDir               Project directory to open (default: current directory).",
    "",
    "Options:",
    "  --check                  Run the non-billable diagnostic: discover vibe-acp,",
    "                           complete the ACP initialize handshake, print the",
    "                           negotiated protocol version, agent info and",
    "                           capabilities, then shut down. Never sends",
    "                           session/new or session/prompt.",
    "  --refresh-catalog        Remove the provider's vibe-agent-catalog.json so",
    "                           the next activation rediscovers models immediately.",
    "                           Cannot be combined with --check.",
    `  --vibe-acp <path>        vibe-acp executable to use (or set ${ENV_EXE}).`,
    "  -- <args...>             Append the remaining arguments to the agent argv",
    "                           (after the configured extraArgs); passed verbatim.",
    "  -h, --help               Show this help and exit.",
    "  -V, --version            Show the version and exit.",
    "",
    "Exit codes:",
    "  0 success, 1 runtime/diagnostic failure (including vibe-acp not installed),",
    "  2 usage error.",
    "",
  ].join("\n");
}
