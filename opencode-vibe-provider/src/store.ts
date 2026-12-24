/**
 * Durable session-row store (Phase 2, R11).
 *
 * Rows are ids, counts, hashes, references and metadata only - never
 * message text. Persistence is a single bounded JSON file in OpenCode's
 * config directory, written atomically (unique tmp + rename) under an
 * exclusive lockfile covering the whole read/merge/write/rename
 * sequence (N3), so concurrent processes cannot lose each other's
 * rows; a torn or oversized file reads as empty rather than failing
 * activation, which costs one re-seed - the pre-R11 behaviour. The
 * host `ctx.storage`
 * Effect API exists, but its promise-context shape is unverified from
 * this plugin's ctx; the config-dir file matches the catalogue-cache
 * precedent and is testable without a live host. Recorded as a bounded
 * deviation in the implementation roadmap (R11 notes), archived at tag
 * `archive/process-docs-pre-v0.2.0`.
 *
 * Limitation (reviewed 2026-12-15): saves hold an exclusive cross-process
 * lock and poll synchronously (Atomics.wait) up to lockWaitMs (default 5 s),
 * which blocks the provider event loop under contention. The synchronous
 * read/merge/write/rename sequence is kept for atomicity; see
 * docs/vibe-provider.md before changing it to an asynchronous design.
 */

import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { ImageRef } from "./attachments.js";
import type { Spend } from "./cost.js";
import type { Counts } from "./usage.js";
import type { WorkspaceTrust } from "vibe-acp-client/vibe";

export const SESSION_STORE_VERSION = 1;
export const MAX_SESSION_ROWS = 50;
const MAX_STORE_BYTES = 1024 * 1024;

/** Cross-process lock tuning for {@link FileSessionStore} (N3). */
export interface FileSessionStoreOptions {
  /** Max ms to wait for a live lock holder before the save fails closed. */
  readonly lockWaitMs?: number;
  /** Steal a lockfile older than this regardless of holder liveness. */
  readonly lockStaleMs?: number;
}

/** Internal test seams; not exported through the provider's public entry point. */
interface StoreTestHooks {
  readonly rename?: (from: string, to: string) => void;
  readonly platform?: NodeJS.Platform;
  readonly writeLock?: (lockPath: string, contents: string) => void;
  readonly renameRetryWindowMs?: number;
}

const LOCK_WAIT_MS_DEFAULT = 5_000;
const LOCK_STALE_MS_DEFAULT = 10_000;
const LOCK_POLL_MS = 10;
const RENAME_RETRY_WINDOW_MS = 2_500;
const RENAME_RETRY_INITIAL_MS = 25;
const RENAME_RETRY_MAX_MS = 250;
/** An unparseable lockfile (holder mid-create) is only stolen past this age. */
const LOCK_UNPARSEABLE_GRACE_MS = 1_000;

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive but owned by another user. ESRCH: dead.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Blocking poll sleep (saves are synchronous; Node permits Atomics.wait). */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // No blocking sleep available: the caller's deadline bounds the spin.
  }
}

function isTransientWindowsFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Replaces the store file atomically. On Windows a reader or scanner can
 * briefly hold the destination open, making renameSync fail with
 * EPERM/EACCES/EBUSY; retry those transient errors with increasing delays
 * within a finite window. POSIX and all other errors fail immediately.
 */
function renameStoreFile(
  from: string,
  to: string,
  platform: NodeJS.Platform,
  rename: (from: string, to: string) => void,
  retryWindowMs: number = RENAME_RETRY_WINDOW_MS,
): void {
  if (platform !== "win32") {
    rename(from, to);
    return;
  }
  const deadline = Date.now() + retryWindowMs;
  let waitMs = RENAME_RETRY_INITIAL_MS;
  for (;;) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      if (!isTransientWindowsFileError(error) || Date.now() >= deadline) {
        throw error;
      }
      sleepSync(Math.min(waitMs, deadline - Date.now()));
      waitMs = Math.min(waitMs * 2, RENAME_RETRY_MAX_MS);
    }
  }
}

function releaseStoreLock(lockPath: string, token: string): void {
  try {
    const holder = readFileSync(lockPath, "utf8").split("\n")[1];
    if (holder === token) unlinkSync(lockPath);
  } catch {
    // Best effort: stale-lock recovery handles leftovers.
  }
}

/**
 * Removes the lockfile when its holder is provably gone: dead pid, or
 * older than the stale bound, or unparseable past the create grace
 * window. Returns true when the caller should retry acquiring
 * immediately (lock gone or just unlinked).
 */
function stealIfStale(lockPath: string, staleMs: number): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(lockPath).mtimeMs;
  } catch {
    return true;
  }
  let pidText: string | undefined;
  try {
    pidText = readFileSync(lockPath, "utf8").split("\n")[0];
  } catch {
    return true;
  }
  const pid = pidText === undefined ? Number.NaN : Number.parseInt(pidText, 10);
  const ageMs = Date.now() - mtimeMs;
  const stale =
    !Number.isInteger(pid) || pid <= 0
      ? ageMs > LOCK_UNPARSEABLE_GRACE_MS
      : ageMs > staleMs || (pid !== process.pid && !pidAlive(pid));
  if (!stale) return false;
  try {
    unlinkSync(lockPath);
  } catch {
    // Another stealer won the race; the create retry arbitrates.
  }
  return true;
}

function writeLockFileExclusive(lockPath: string, contents: string): void {
  writeFileSync(lockPath, contents, { encoding: "utf8", flag: "wx" });
}

/**
 * Acquires `<storePath>.lock` by exclusive create and returns its
 * release. A live holder is polled until `waitMs` elapses; a holder
 * that died (crash/kill mid-save) is stolen immediately, and any
 * holder older than `staleMs` is stolen regardless. On Windows a
 * delete-pending or scanner-held lockfile can make the exclusive open
 * fail transiently with EPERM/EACCES/EBUSY; those errors are retried
 * within the same deadline without stealing. Exhaustion throws: callers
 * treat a failed persist as refuse/stale, which is the fail-closed
 * outcome (a lost update would be worse).
 */
function acquireStoreLock(
  storePath: string,
  waitMs: number,
  staleMs: number,
  platform: NodeJS.Platform = process.platform,
  writeLock: (lockPath: string, contents: string) => void = writeLockFileExclusive,
): () => void {
  const lockPath = `${storePath}.lock`;
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  let first = true;
  let transientError: unknown;
  for (;;) {
    if (!first && Date.now() >= deadline) {
      if (transientError !== undefined) throw transientError;
      throw new Error(
        `session store lock: timed out after ${waitMs}ms waiting for ${lockPath}`,
      );
    }
    first = false;
    try {
      writeLock(lockPath, `${process.pid}\n${token}\n`);
      return () => releaseStoreLock(lockPath, token);
    } catch (error) {
      if (platform === "win32" && isTransientWindowsFileError(error)) {
        transientError = error;
        if (Date.now() < deadline) {
          sleepSync(Math.min(LOCK_POLL_MS, deadline - Date.now()));
        }
        continue;
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      transientError = undefined;
    }
    if (!stealIfStale(lockPath, staleMs)) sleepSync(LOCK_POLL_MS);
  }
}

export interface InflightRecord {
  /** Per-message prompt fingerprints after this delivery (full new lineage). */
  readonly deliveredFingerprints: readonly string[];
  /** Image references this delivery carried, flattened in prompt order. */
  readonly imageRefs: readonly ImageRef[];
  /** Journal entries accepted before this delivery. */
  readonly messagesBefore: number;
  /** Text of the last delivered message (replay tail match). */
  readonly lastText: string;
  /** True when the delivery was a whole-conversation seed. */
  readonly seed: boolean;
}

export interface SessionRow {
  readonly v: number;
  readonly sessionID: string;
  readonly vibeSessionId: string;
  readonly cwd: string;
  readonly workspaceTrust?: WorkspaceTrust;
  readonly modelId: string;
  readonly thinking: string | null;
  /** Canonical prompt fingerprints in delivery order (text + images). */
  readonly deliveredFingerprints: readonly string[];
  /** Image references per delivered message, parallel to the fingerprints. */
  readonly deliveredImages: readonly (readonly ImageRef[])[];
  readonly messages: number;
  readonly baseline?: Counts;
  readonly spend?: Spend;
  readonly title?: string;
  readonly claimedTitle?: string;
  readonly inflight?: InflightRecord;
  readonly stale?: boolean;
  /** Per-journal-entry mapping (Phase 3, R16): id from load replays, covers count. */
  readonly journal?: readonly { readonly id?: string; readonly covers: number }[];
  /** Assistant message ids from other providers already delivered (catch-up). */
  readonly foreign?: readonly string[];
  /** Background notification ids awaiting delivery (wakes, R15). */
  readonly pendingWakes?: readonly string[];
  /** Wake ids already delivered; a repeat is refused, never replayed. */
  readonly committedWakes?: readonly string[];
  /** Fork cut (delivered-message count) to apply at the next open (R16). */
  readonly pendingForkCut?: number;
  /** Revert cut (delivered-message count) to apply at the next turn (R16). */
  readonly pendingRevertCut?: number;
}

export interface SessionStore {
  load(): SessionRow[] | Promise<SessionRow[]>;
  /**
   * Persists rows. `deletedSessionIDs` names rows this process removed
   * since its last save: implementations merge against the current
   * stored set (F3) so another process's rows survive this save, while
   * tombstoned ids do not resurrect.
   */
  save(
    rows: readonly SessionRow[],
    deletedSessionIDs?: readonly string[],
  ): void | Promise<void>;
}

/** Merge rule shared by both stores: incoming wins per id, tombstones drop. */
function mergeRows(
  current: readonly SessionRow[],
  incoming: readonly SessionRow[],
  deleted: ReadonlySet<string>,
): SessionRow[] {
  const byId = new Map<string, SessionRow>();
  for (const row of current) {
    if (!deleted.has(row.sessionID)) byId.set(row.sessionID, row);
  }
  for (const row of incoming) byId.set(row.sessionID, row);
  return [...byId.values()].slice(0, MAX_SESSION_ROWS);
}

/** Volatile store for tests and store-less registries. */
export class MemorySessionStore implements SessionStore {
  private rows: SessionRow[] = [];

  load(): SessionRow[] {
    return [...this.rows];
  }

  save(rows: readonly SessionRow[], deletedSessionIDs: readonly string[] = []): void {
    this.rows = mergeRows(this.rows, rows, new Set(deletedSessionIDs));
  }
}

function isImageRef(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["sha256"] === "string" &&
    typeof record["mediaType"] === "string" &&
    typeof record["bytes"] === "number" &&
    Number.isFinite(record["bytes"]) &&
    record["bytes"] >= 0
  );
}

function isOptionalCut(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isInteger(value) && value >= 0)
  );
}

function isRow(value: unknown): value is SessionRow {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record["v"] === SESSION_STORE_VERSION &&
    typeof record["sessionID"] === "string" &&
    record["sessionID"].length > 0 &&
    typeof record["vibeSessionId"] === "string" &&
    Array.isArray(record["deliveredFingerprints"]) &&
    record["deliveredFingerprints"].every((f) => typeof f === "string") &&
    Array.isArray(record["deliveredImages"]) &&
    record["deliveredImages"].every(
      (refs) => Array.isArray(refs) && refs.every((ref) => isImageRef(ref)),
    ) &&
    isOptionalCut(record["pendingForkCut"]) &&
    isOptionalCut(record["pendingRevertCut"])
  );
}

/** Serializes rows under the store's byte ceiling by evicting oldest rows. */
function serializeBounded(rows: readonly SessionRow[]): string {
  let kept = rows.slice(0, MAX_SESSION_ROWS);
  let text = JSON.stringify(kept);
  while (kept.length > 0 && Buffer.byteLength(text, "utf8") > MAX_STORE_BYTES) {
    kept = kept.slice(1);
    text = JSON.stringify(kept);
  }
  return text;
}

/** One JSON file, atomic replace under a cross-process lock, bounded rows/bytes. */
export class FileSessionStore implements SessionStore {
  constructor(
    private readonly path: string,
    private readonly lockOptions: FileSessionStoreOptions = {},
    private readonly testHooks: StoreTestHooks = {},
  ) {}

  load(): SessionRow[] {
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch {
      return [];
    }
    if (text.length > MAX_STORE_BYTES) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRow).slice(0, MAX_SESSION_ROWS);
  }

  save(rows: readonly SessionRow[], deletedSessionIDs: readonly string[] = []): void {
    // The whole read/merge/write/rename sequence runs under the lock
    // (N3): a unique tmp name alone cannot stop a peer process from
    // merge-reading our half-written tmp or overwriting rows it never
    // saw. Re-read before writing so another process's rows survive
    // (F3); tombstones (this process's deletions) still win over disk
    // copies.
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const platform = this.testHooks.platform ?? process.platform;
    const release = acquireStoreLock(
      this.path,
      this.lockOptions.lockWaitMs ?? LOCK_WAIT_MS_DEFAULT,
      this.lockOptions.lockStaleMs ?? LOCK_STALE_MS_DEFAULT,
      platform,
      this.testHooks.writeLock ?? writeLockFileExclusive,
    );
    try {
      const merged = mergeRows(this.load(), rows, new Set(deletedSessionIDs));
      const serialized = serializeBounded(merged);
      const tmp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
        renameStoreFile(
          tmp,
          this.path,
          platform,
          this.testHooks.rename ?? renameSync,
          this.testHooks.renameRetryWindowMs,
        );
      } catch (error) {
        try {
          unlinkSync(tmp);
        } catch {
          // Best-effort tmp cleanup; the save has already failed.
        }
        throw error;
      }
    } finally {
      release();
    }
  }
}

export function sessionStorePath(configDir: string): string {
  return join(configDir, "vibe-agent-sessions.json");
}
