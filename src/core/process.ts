/**
 * Process manager abstraction (docs/architecture.md 7.1, 9.2).
 *
 * Implemented by src/process (task T09). Contract notes that the
 * implementation must uphold:
 * - spawn takes an executable path plus an arg ARRAY; no shell string exists;
 * - stdin/stdout carry ACP NDJSON and nothing else writes to them;
 * - stderr is drained into a bounded tail and the log;
 * - shutdown is idempotent and escalates stdin EOF -> SIGTERM -> SIGKILL;
 * - posix kills the process group, win32 uses taskkill /T.
 */

import type { Unsubscribe } from "./types.js";

export type Platform = "linux" | "darwin" | "win32";

export interface DiscoveryProbe {
  readonly path: string;
  readonly exists: boolean;
  readonly executable: boolean;
}

export interface DiscoveryResult {
  readonly found: boolean;
  readonly executablePath: string | null;
  readonly source: "config" | "path" | "known-location";
  readonly probes: readonly DiscoveryProbe[];
  readonly platform: Platform;
}

export interface SpawnOptions {
  readonly executablePath: string;
  /** Literal arg array only. Never a shell command string. */
  readonly args: readonly string[];
  /** Absolute project directory. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Covers spawn-to-initialize-response; expiry still runs the shutdown ladder. */
  readonly startupTimeoutMs: number;
  /** Log correlation label ("vibe-acp", "fake-agent"). */
  readonly label: string;
}

export interface ExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly at: number;
}

export interface ProcessHandle {
  readonly pid: number;
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  readonly exited: Promise<ExitInfo>;
  readonly startupTimedOut: boolean;
  readonly running: boolean;
  onExit(listener: (info: ExitInfo) => void): Unsubscribe;
  onStderrLine(listener: (line: string) => void): Unsubscribe;
  stderrTail(maxLines?: number): readonly string[];
  /** Resolves on exit; rejects with StartupTimeoutError after the timeout. */
  waitForExit(timeoutMs?: number): Promise<ExitInfo>;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface ShutdownOptions {
  readonly stdinEndWaitMs?: number;
  readonly termWaitMs?: number;
  readonly killWaitMs?: number;
  readonly postExitDrainMs?: number;
}

export interface ShutdownReport {
  readonly escalated: "already-exited" | "stdin-end" | "sigterm" | "sigkill";
  readonly exit: ExitInfo;
  readonly orphansKilled: number;
  readonly durationMs: number;
  readonly pipeDrainTimedOut: boolean;
}

export interface ProcessManager {
  readonly platform: Platform;
  /** config override -> PATH -> known install locations. */
  discover(override?: { readonly executablePath?: string }): Promise<DiscoveryResult>;
  spawn(options: SpawnOptions): Promise<ProcessHandle>;
  /** Idempotent, memoized teardown of one child. */
  shutdown(handle: ProcessHandle, options?: ShutdownOptions): Promise<ShutdownReport>;
  /** SIGINT/SIGTERM/SIGHUP/uncaughtException route through the same shutdown. */
  installSignalHandlers(onSignal: (signal: NodeJS.Signals) => Promise<void>): Unsubscribe;
}
