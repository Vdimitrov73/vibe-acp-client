/**
 * `--check` diagnostic (docs/architecture.md 4.2, 9.4; plan task T16).
 *
 * Non-billable by construction: it discovers vibe-acp, spawns it, completes the
 * ACP `initialize` handshake, prints the negotiated protocol version, agent
 * info, agent capabilities and the client capabilities we advertised, then runs
 * the shutdown ladder. It never calls `session/new`, never sends
 * `session/prompt`, and never authenticates; an agent that advertises auth
 * methods is reported but left alone. Integration tests assert the zero-prompt
 * property from the fake agent's request log.
 *
 * Output goes to stdout on purpose: for `--check` the diagnostics ARE the
 * command's output. The ACP transport is a separate pipe, and the logger only
 * ever writes to its file.
 */

import { dirname } from "node:path";
import {
  AcpClient,
  CLIENT_NAME,
  type CapabilityLedger,
} from "../acp/index.js";
import {
  AppError,
  isAppError,
  readPackageVersion,
  type DiscoveryResult,
  type Platform,
} from "../core/index.js";
import type { Logger } from "../core/logging.js";
import type { ProcessHandle } from "../core/process.js";
import { NULL_LOGGER } from "../logging/index.js";
import {
  DEFAULT_EXECUTABLE,
  ProcessManager,
  currentPlatform,
  discoverExecutable,
  type DiscoveryDeps,
} from "../process/index.js";

/** Hard ceiling for the whole handshake, so `--check` can never hang. */
export const DEFAULT_CHECK_TIMEOUT_MS = 45_000;

/** Official installation path, matching docs/research/vibe-harness.md. */
export const VIBE_INSTALL_HINT = [
  "Install the official Mistral Vibe CLI:",
  "  uv tool install mistral-vibe",
  "  see https://docs.mistral.ai/vibe/code/cli/install-setup",
].join("\n");

export interface CheckOptions {
  /** Absolute project directory; also the ACP root advertised in initialize. */
  readonly projectDir: string;
  /** Config/flag/env executable: a bare name or an explicit path. */
  readonly executablePath?: string;
  /** Literal agent argv; never a shell string. */
  readonly args?: readonly string[];
  /** Tool version reported in the initialize clientInfo. */
  readonly version?: string;
  /** Discovery overrides (env/platform/known locations) for deterministic tests. */
  readonly discovery?: DiscoveryDeps;
  /** Environment overrides for the spawned agent only. */
  readonly spawnEnv?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  readonly processManager?: ProcessManager;
  /** One line per call; defaults to process.stdout. */
  readonly stdout?: (line: string) => void;
}

export interface CheckResult {
  readonly exitCode: 0 | 1;
  readonly summary: string;
  readonly pid: number | null;
  readonly executablePath: string | null;
  readonly processExited: boolean;
}

/**
 * Runs the handshake-only diagnostic. Expected failures (not installed, auth
 * required, timeout, agent crash) are reported and mapped to exit code 1; the
 * function does not throw for them, so the CLI can set `process.exitCode`.
 */
export async function runCheck(options: CheckOptions): Promise<CheckResult> {
  const out = lineWriter(options.stdout);
  const logger = options.logger ?? NULL_LOGGER;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const platform: Platform = options.discovery?.platform ?? currentPlatform();
  const projectDir = options.projectDir;

  out("vibe-acp-client --check");
  out(`platform: ${platform}`);
  out(`project: ${projectDir}`);

  const configured = options.executablePath?.trim() ?? "";
  let discovery: DiscoveryResult;
  try {
    discovery = await discoverExecutable(configured.length > 0 ? configured : DEFAULT_EXECUTABLE, {
      platform,
      ...options.discovery,
    });
  } catch (error) {
    out(`--check failed: ${describeError(error)}`);
    return result(1, "discovery failed", null, null, true);
  }

  const executablePath = discovery.found ? discovery.executablePath : null;
  if (executablePath === null) {
    printNotInstalled(discovery, configured, out);
    return result(1, "vibe-acp not installed", null, null, true);
  }

  out(`executable: ${executablePath}`);
  out(`discoverySource: ${discovery.source}`);

  const manager =
    options.processManager ??
    new ProcessManager({ logger, platform, startupTimeoutMs: timeoutMs });

  let handle: ProcessHandle | null = null;
  let client: AcpClient | null = null;
  let ledger: CapabilityLedger | null = null;
  let failure: string | null = null;

  try {
    handle = await manager.spawnAgent({
      executable: executablePath,
      args: [...(options.args ?? [])],
      cwd: projectDir,
      env: options.spawnEnv ?? {},
      startupTimeoutMs: timeoutMs,
      label: "vibe-acp(check)",
    });
    client = new AcpClient({
      process: handle,
      clientInfo: {
        name: CLIENT_NAME,
        version: options.version ?? readPackageVersion(),
      },
      // Same root/handlers as the interactive run, so the printed client
      // capabilities are exactly what a real session would advertise.
      projectRoot: projectDir,
      logger,
      requestTimeoutMs: timeoutMs,
      // Without this the client's own 45 s initialize cap wins over a longer budget.
      startupTimeoutMs: timeoutMs,
      platform,
    });
    ledger = await withDeadline(client.start(), timeoutMs, "ACP initialize");
  } catch (error) {
    failure = describeError(error);
    logger.warn("check handshake failed", { reason: failure });
  }

  if (ledger !== null) {
    printLedger(ledger, out);
  } else {
    out(`--check failed: ${failure ?? "unknown error"}`);
    const stderrTail = handle?.stderrTail(10) ?? [];
    if (stderrTail.length > 0) {
      out("agent stderr:");
      for (const line of stderrTail) out(`  ${line}`);
    }
  }

  const pid = handle?.pid ?? null;
  if (client !== null) {
    try {
      await client.close({ reason: "check-complete" });
    } catch (error) {
      logger.warn("ACP close during check failed", { reason: String(error) });
    }
  }
  if (handle !== null) {
    await shutdownHandle(manager, handle, logger);
  }

  const processExited = handle === null ? true : !handle.running;
  if (ledger !== null) {
    out("result: ok");
    return result(0, "ok", pid, executablePath, processExited);
  }
  return result(1, failure ?? "handshake failed", pid, executablePath, processExited);
}

function result(
  exitCode: 0 | 1,
  summary: string,
  pid: number | null,
  executablePath: string | null,
  processExited: boolean,
): CheckResult {
  return { exitCode, summary, pid, executablePath, processExited };
}

function printLedger(ledger: CapabilityLedger, out: (line: string) => void): void {
  out(`protocolVersion: ${ledger.protocolVersion}`);
  out(`agentInfo.name: ${ledger.agentInfo.name}`);
  out(`agentInfo.version: ${ledger.agentInfo.version}`);
  if (ledger.agentInfo.title !== undefined) {
    out(`agentInfo.title: ${ledger.agentInfo.title}`);
  }
  out(`agentCapabilities: ${cappedJson(ledger.raw.agentCapabilities)}`);
  out(`clientCapabilities: ${cappedJson(ledger.advertised)}`);
  const features = [...ledger.supported].sort();
  out(`supportedFeatures: ${features.length > 0 ? features.join(", ") : "(none)"}`);
  if (ledger.authMethods.length > 0) {
    const methods = ledger.authMethods.map((method) => method.id).join(", ");
    out(`authMethods: ${methods} (reported only; --check does not authenticate)`);
  } else {
    out("authMethods: (none)");
  }
}

function printNotInstalled(
  discovery: DiscoveryResult,
  configured: string,
  out: (line: string) => void,
): void {
  const requested = configured.length > 0 ? configured : DEFAULT_EXECUTABLE;
  const configuredNote =
    configured.length > 0 && discovery.source === "config"
      ? ` (configured path: ${configured})`
      : requested !== DEFAULT_EXECUTABLE
        ? ` ('${requested}')`
        : "";
  out(`vibe-acp not found${configuredNote} on ${discovery.platform}.`);

  const directories = [...new Set(discovery.probes.map((probe) => dirname(probe.path)))];
  out(`searched: ${directories.length > 0 ? directories.slice(0, 8).join(", ") : "(nothing)"}`);
  const unusable = discovery.probes
    .filter((probe) => probe.exists && !probe.executable)
    .map((probe) => probe.path);
  if (unusable.length > 0) {
    out(`exists but is not executable: ${unusable.join(", ")}`);
  }
  for (const line of VIBE_INSTALL_HINT.split("\n")) out(line);
  out("Alternatively pass --vibe-acp <path> (or set VIBE_ACP_CLIENT_VIBE_ACP).");
}

async function shutdownHandle(
  manager: ProcessManager,
  handle: ProcessHandle,
  logger: Logger,
): Promise<void> {
  try {
    await manager.shutdown(handle, {
      stdinEndWaitMs: 1_000,
      termWaitMs: 1_000,
      killWaitMs: 500,
      postExitDrainMs: 150,
    });
  } catch (error) {
    logger.warn("process shutdown during check failed", { reason: String(error) });
  }
  try {
    await handle.waitForExit(2_000);
  } catch {
    // The ladder already escalated; force the tree down as a last resort.
    handle.kill("SIGKILL");
    manager.killAllSync();
  }
  if (handle.running) manager.killAllSync();
}

function withDeadline<T>(work: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(
        new AppError({
          code: "startup-timeout",
          message: `${label} timed out after ${timeoutMs}ms`,
        }),
      );
    }, timeoutMs);
    timer.unref();
    work.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

function describeError(error: unknown): string {
  if (isAppError(error)) {
    return error.detail === null ? error.message : `${error.message} (${error.detail})`;
  }
  return error instanceof Error ? error.message : String(error);
}

function cappedJson(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value ?? null);
  } catch {
    text = String(value);
  }
  if (text === undefined) text = "null";
  const limit = 2_000;
  return text.length <= limit ? text : `${text.slice(0, limit)}...(truncated)`;
}

function lineWriter(sink: ((line: string) => void) | undefined): (line: string) => void {
  if (sink !== undefined) return sink;
  return (line: string): void => {
    process.stdout.write(`${line}\n`);
  };
}
