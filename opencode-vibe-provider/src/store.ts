/**
 * Durable session-row store (Phase 2, R11).
 *
 * Rows are ids, counts, hashes, references and metadata only - never
 * message text. Persistence is a single bounded JSON file in OpenCode's
 * config directory, written atomically (unique tmp + rename) under an
 * exclusive lockfile covering the whole read/merge/write/rename
 * sequence (N3), so concurrent processes cannot lose each other's
 * rows; a torn or oversized file reads as empty rather than failing
 * activation, which costs one re-seed - the pre-R11 behaviour. A damaged
 * row costs only its own session: it is dropped (one re-seed), or kept as
 * refused when it may hold an unproven delivery. The
 * host `ctx.storage`
 * Effect API exists, but its promise-context shape is unverified from
 * this plugin's ctx; the config-dir file matches the catalogue-cache
 * precedent and is testable without a live host. Recorded as a bounded
 * deviation in the implementation roadmap (R11 notes), archived at tag
 * `archive/process-docs-pre-v0.2.0`.
 *
 * Retention keeps the newest rows, active turns first. A store that exists
 * but cannot be read fails the load instead of reading as empty. Callers save
 * only the rows they changed, so peers' rows survive; two processes driving
 * the same session are still last-writer-wins.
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
  readonly readFile?: (path: string) => string;
  readonly readRetryWindowMs?: number;
}

const LOCK_WAIT_MS_DEFAULT = 5_000;
const LOCK_STALE_MS_DEFAULT = 10_000;
const LOCK_POLL_MS = 10;
const RENAME_RETRY_WINDOW_MS = 2_500;
const RENAME_RETRY_INITIAL_MS = 25;
const RENAME_RETRY_MAX_MS = 250;
const READ_RETRY_WINDOW_MS = 500;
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
  /** Epoch ms of the last saved change; absent (oldest) on older rows. */
  readonly updatedAt?: number;
}

/** An overflow eviction: removes a stored row only if no peer moved it on. */
export interface EvictedRow {
  readonly sessionID: string;
  /** `updatedAt` of the version the caller evicted. */
  readonly updatedAt: number;
}

export interface SessionStore {
  load(): SessionRow[] | Promise<SessionRow[]>;
  /**
   * Persists the rows this process changed. `deletedSessionIDs` names rows
   * it removed since its last save: implementations merge against the
   * current stored set (F3) so another process's rows survive this save,
   * while tombstoned ids do not resurrect. `evicted` names overflow
   * removals, which spare rows that are newer or still unproven.
   */
  save(
    rows: readonly SessionRow[],
    deletedSessionIDs?: readonly string[],
    evicted?: readonly EvictedRow[],
  ): void | Promise<void>;
}

function stampOf(row: SessionRow): number {
  return typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt)
    ? row.updatedAt
    : 0;
}

/** Retention rank: an active turn outranks a refused session, then the rest. */
function rankOf(row: SessionRow): number {
  if (row.stale === true) return 1;
  return row.inflight === undefined ? 0 : 2;
}

/** Next row to drop from an oldest-first list: lowest rank, then oldest. */
function evictionIndex(rows: readonly SessionRow[]): number {
  let index = 0;
  for (let i = 1; i < rows.length; i += 1) {
    if (rankOf(rows[i] as SessionRow) < rankOf(rows[index] as SessionRow)) index = i;
  }
  return index;
}

/** Orders rows oldest first (ties keep their order) and applies the row cap. */
function retainRows(rows: readonly SessionRow[]): SessionRow[] {
  const kept = [...rows].sort((a, b) => stampOf(a) - stampOf(b));
  while (kept.length > MAX_SESSION_ROWS) kept.splice(evictionIndex(kept), 1);
  return kept;
}

/** Merge rule shared by both stores: incoming wins per id, tombstones drop. */
function mergeRows(
  current: readonly SessionRow[],
  incoming: readonly SessionRow[],
  deleted: ReadonlySet<string>,
  evicted: readonly EvictedRow[],
): SessionRow[] {
  const evictedAt = new Map(evicted.map((item) => [item.sessionID, item.updatedAt]));
  const byId = new Map<string, SessionRow>();
  for (const row of current) {
    if (deleted.has(row.sessionID)) continue;
    const seen = evictedAt.get(row.sessionID);
    if (seen !== undefined && stampOf(row) <= seen && rankOf(row) === 0) continue;
    byId.set(row.sessionID, row);
  }
  for (const row of incoming) byId.set(row.sessionID, row);
  return retainRows([...byId.values()]);
}

/** Volatile store for tests and store-less registries. */
export class MemorySessionStore implements SessionStore {
  private rows: SessionRow[] = [];

  load(): SessionRow[] {
    return [...this.rows];
  }

  save(
    rows: readonly SessionRow[],
    deletedSessionIDs: readonly string[] = [],
    evicted: readonly EvictedRow[] = [],
  ): void {
    this.rows = mergeRows(this.rows, rows, new Set(deletedSessionIDs), evicted);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isCount(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isListOf(value: unknown, item: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(item);
}

function isOptional(value: unknown, check: (entry: unknown) => boolean): boolean {
  return value === undefined || check(value);
}

/** What a session cannot be resumed without, and every row has always had. */
function hasCoreFields(record: Record<string, unknown>): boolean {
  return (
    isString(record["vibeSessionId"]) &&
    isString(record["cwd"]) &&
    isString(record["modelId"]) &&
    (record["thinking"] === null || isString(record["thinking"])) &&
    isCount(record["messages"]) &&
    isListOf(record["deliveredFingerprints"], isString) &&
    isListOf(record["deliveredImages"], (refs) => isListOf(refs, isImageRef)) &&
    isOptional(record["pendingForkCut"], isCount) &&
    isOptional(record["pendingRevertCut"], isCount)
  );
}

function isInflight(value: unknown): boolean {
  return (
    isRecord(value) &&
    isListOf(value["deliveredFingerprints"], isString) &&
    isListOf(value["imageRefs"], isImageRef) &&
    isCount(value["messagesBefore"]) &&
    isString(value["lastText"]) &&
    typeof value["seed"] === "boolean"
  );
}

/** Fields a session also runs without; a damaged one is left out of the row. */
const OPTIONAL_FIELDS: Readonly<Record<string, (value: unknown) => boolean>> = {
  workspaceTrust: (value) => value === "trusted" || value === "session" || value === "untrusted",
  baseline: (value) =>
    isRecord(value) &&
    ["input", "cached", "output"].every((key) => isOptional(value[key], isNumber)),
  spend: (value) => isRecord(value) && isNumber(value["usd"]) && isNumber(value["reading"]),
  title: isString,
  claimedTitle: isString,
  journal: (value) =>
    isListOf(
      value,
      (item) => isRecord(item) && isCount(item["covers"]) && isOptional(item["id"], isString),
    ),
  foreign: (value) => isListOf(value, isString),
  pendingWakes: (value) => isListOf(value, isString),
  committedWakes: (value) => isListOf(value, isString),
  updatedAt: isNumber,
};

/**
 * A stored row that is safe to load, or null for one that only costs its
 * session a re-seed. A row that may hold an unproven delivery is never
 * dropped for damage: without it the same prompt could run twice, so it
 * comes back as `stale`, which refuses the session.
 */
function readRow(value: unknown): SessionRow | null {
  if (!isRecord(value) || value["v"] !== SESSION_STORE_VERSION) return null;
  const sessionID = value["sessionID"];
  if (!isString(sessionID) || sessionID.length === 0) return null;
  const { inflight, stale, ...rest } = value;
  const unproven = inflight !== undefined || (stale !== undefined && stale !== false);
  if (!hasCoreFields(rest)) {
    if (!unproven) return null;
    return {
      v: SESSION_STORE_VERSION,
      sessionID,
      vibeSessionId: isString(rest["vibeSessionId"]) ? rest["vibeSessionId"] : "",
      cwd: isString(rest["cwd"]) ? rest["cwd"] : "",
      modelId: isString(rest["modelId"]) ? rest["modelId"] : "",
      thinking: null,
      deliveredFingerprints: [],
      deliveredImages: [],
      messages: 0,
      stale: true,
      ...(isNumber(rest["updatedAt"]) ? { updatedAt: rest["updatedAt"] } : {}),
    };
  }
  for (const [field, check] of Object.entries(OPTIONAL_FIELDS)) {
    if (!isOptional(rest[field], check)) delete rest[field];
  }
  const proven = isOptional(inflight, isInflight);
  return {
    ...rest,
    ...(proven && inflight !== undefined ? { inflight } : {}),
    ...(!proven || (stale !== undefined && stale !== false) ? { stale: true } : {}),
  } as unknown as SessionRow;
}

/** Serializes rows under the store's byte ceiling, evicting like the row cap. */
function serializeBounded(rows: readonly SessionRow[]): string {
  const kept = retainRows(rows);
  let text = JSON.stringify(kept);
  while (kept.length > 0 && Buffer.byteLength(text, "utf8") > MAX_STORE_BYTES) {
    kept.splice(evictionIndex(kept), 1);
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
    const text = this.readStoreText();
    if (text === null || text.length > MAX_STORE_BYTES) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return retainRows(
      parsed.map((value: unknown) => readRow(value)).filter((row) => row !== null),
    );
  }

  /**
   * `null` only when no store file exists. Lock and sharing errors are retried
   * briefly, then thrown: an unreadable store must never pass for an empty one.
   */
  private readStoreText(): string | null {
    const read = this.testHooks.readFile ?? ((path: string) => readFileSync(path, "utf8"));
    const deadline =
      Date.now() + (this.testHooks.readRetryWindowMs ?? READ_RETRY_WINDOW_MS);
    let waitMs = RENAME_RETRY_INITIAL_MS;
    for (;;) {
      try {
        return read(this.path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return null;
        const transient = code === "EAGAIN" || isTransientWindowsFileError(error);
        if (!transient || Date.now() >= deadline) throw error;
        sleepSync(Math.min(waitMs, deadline - Date.now()));
        waitMs = Math.min(waitMs * 2, RENAME_RETRY_MAX_MS);
      }
    }
  }

  save(
    rows: readonly SessionRow[],
    deletedSessionIDs: readonly string[] = [],
    evicted: readonly EvictedRow[] = [],
  ): void {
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
      const merged = mergeRows(this.load(), rows, new Set(deletedSessionIDs), evicted);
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
