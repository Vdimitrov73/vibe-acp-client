/**
 * Permission manager (component 7): pending queue, ask-first policy, option-id
 * mapping, timeout deny, cancel-all and the event stream
 * (docs/architecture.md 4.4, 7.7; docs/acp-compatibility.md 1.3).
 *
 * Every request is answered exactly once. Nothing reaches the agent as silence:
 * the handler promise always resolves, with `selected` or `cancelled` (vibe
 * treats `cancelled` as DENY). Dangerous requests are never auto-approved: when
 * the configured mode says "allow" they still wait for an explicit interactive
 * `answer()` and fall back to a deny on timeout. With no interactive listener
 * the manager fails closed immediately.
 */

import { methods } from "@agentclientprotocol/sdk";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import { AppError } from "../core/errors.js";
import type { Logger } from "../core/logging.js";
import type {
  PendingPermission,
  PermissionAnswer,
  PermissionOutcome,
  PermissionToolCallSummary,
} from "../core/permissions.js";
import { toSessionId, toToolCallId, type Unsubscribe } from "../core/types.js";
import {
  classifyOption,
  isDangerousRequest,
  pickAutoAllowOption,
} from "./policy.js";
import type {
  PermissionCancelReason,
  PermissionDefaultMode,
  PermissionHandlerHost,
  PermissionManagerEvent,
  PermissionManagerListener,
  PermissionManagerOptions,
  PermissionPolicy,
} from "./types.js";

/** An unanswered request is denied after five minutes by default. */
export const DEFAULT_PERMISSION_TIMEOUT_MS = 300_000;

/** How many settled outcomes are retained for late `waitForAnswer` calls. */
const SETTLED_HISTORY_LIMIT = 128;

/** How many streamed tool-call details are kept to enrich sparse permission requests. */
const TOOL_CALL_CACHE_LIMIT = 512;

/** Per-entry cap for cached `rawInput`; larger payloads are not retained. */
const TOOL_CALL_RAW_INPUT_MAX_BYTES = 64 * 1024;

/** Details a `session/update` tool_call notification carried for one tool call. */
interface CachedToolCall {
  title?: string;
  name?: string;
  kind?: string;
  rawInput?: unknown;
  sequence: number;
}

function cloneBoundedRawInput(value: unknown): { readonly value: unknown } | null {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return null;
    if (Buffer.byteLength(serialized, "utf8") > TOOL_CALL_RAW_INPUT_MAX_BYTES) return null;
    return { value: JSON.parse(serialized) as unknown };
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Caller contract violation (unknown request id, option not offered). */
export class PermissionError extends AppError {
  constructor(message: string) {
    super({ code: "internal", message });
  }
}

interface PendingRecord {
  readonly permission: PendingPermission;
  readonly promise: Promise<PermissionOutcome>;
  readonly resolve: (outcome: PermissionOutcome) => void;
  timer: NodeJS.Timeout | null;
  settled: boolean;
}

function createRecord(permission: PendingPermission): PendingRecord {
  let resolveFn: (outcome: PermissionOutcome) => void = () => undefined;
  const promise = new Promise<PermissionOutcome>((resolve) => {
    resolveFn = resolve;
  });
  return {
    permission,
    promise,
    resolve: (outcome) => {
      resolveFn(outcome);
    },
    timer: null,
    settled: false,
  };
}

/** Maps our outcome onto the ACP wire response. */
export function toRequestPermissionResponse(
  outcome: PermissionOutcome,
): RequestPermissionResponse {
  if (outcome.kind === "selected") {
    return { outcome: { outcome: "selected", optionId: outcome.optionId } };
  }
  // `cancelled` and `timeout` are both a deny on the wire.
  return { outcome: { outcome: "cancelled" } };
}

export class PermissionManager {
  private readonly policy: PermissionPolicy;
  private readonly timeoutMs: number;
  private readonly logger: Logger | undefined;
  private readonly listeners = new Set<PermissionManagerListener>();
  private readonly pending = new Map<string, PendingRecord>();
  private readonly settled = new Map<string, PermissionOutcome>();
  private readonly toolCalls = new Map<string, Map<string, CachedToolCall>>();
  private toolCallSequence = 0;
  private toolCallCount = 0;
  private counter = 0;

  constructor(options: PermissionManagerOptions = {}) {
    const defaultMode = options.policy?.defaultMode ?? "ask";
    if (defaultMode !== "ask" && defaultMode !== "allow" && defaultMode !== "reject") {
      throw new AppError({
        code: "config",
        message: `invalid permission defaultMode: ${String(defaultMode)}`,
      });
    }
    this.policy = { defaultMode };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PERMISSION_TIMEOUT_MS;
    this.logger = options.logger;
  }

  get defaultMode(): PermissionDefaultMode {
    return this.policy.defaultMode;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  /**
   * Installs `session/request_permission` on the client. Call after
   * `AcpClient.start()` (the client registers its own fail-closed default while
   * building the app, and the last registration wins).
   */
  registerAsHandler(host: PermissionHandlerHost): void {
    host.registerRequestHandler<RequestPermissionRequest, RequestPermissionResponse>(
      methods.client.session.requestPermission,
      (params) => this.request(params),
    );
  }

  /**
   * Records tool-call details from a `session/update` notification so a later
   * sparse `session/request_permission` can be enriched. Vibe 3.2.7 sends
   * main-session permission requests carrying only the tool call id; the
   * title, kind, name and raw input were streamed earlier as tool_call
   * notifications. The cache is keyed per session and bounded.
   */
  observeUpdate(sessionId: string, update: unknown): void {
    const record = asRecord(update);
    if (record === undefined) return;
    const type = record["sessionUpdate"];
    if (type !== "tool_call" && type !== "tool_call_update") return;
    const toolCallId = nonEmptyString(record["toolCallId"]);
    if (toolCallId === undefined) return;

    let sessionCalls = this.toolCalls.get(sessionId);
    if (sessionCalls === undefined) {
      sessionCalls = new Map<string, CachedToolCall>();
      this.toolCalls.set(sessionId, sessionCalls);
    }
    const previous = sessionCalls.get(toolCallId);
    const next: CachedToolCall = { ...(previous ?? {}), sequence: 0 };
    const title = nonEmptyString(record["title"]);
    if (title !== undefined) next.title = title;
    const kind = nonEmptyString(record["kind"]);
    if (kind !== undefined) next.kind = kind;
    const meta = asRecord(record["_meta"]);
    const metaToolName = nonEmptyString(meta?.["tool_name"]);
    const name = metaToolName ?? nonEmptyString(record["name"]);
    if (name !== undefined) next.name = name;
    if (record["rawInput"] !== undefined && record["rawInput"] !== null) {
      const cloned = cloneBoundedRawInput(record["rawInput"]);
      if (cloned !== null) {
        next.rawInput = cloned.value;
      } else {
        // Oversized or unserializable input is dropped rather than retained;
        // a later sparse request then fails closed instead of using stale data.
        delete next.rawInput;
      }
    }
    next.sequence = (this.toolCallSequence += 1);
    if (previous === undefined) this.toolCallCount += 1;
    // Refresh insertion order within the session map.
    sessionCalls.delete(toolCallId);
    sessionCalls.set(toolCallId, next);
    while (this.toolCallCount > TOOL_CALL_CACHE_LIMIT && this.evictOldestToolCall()) {
      // Evict globally oldest entries until the bound holds.
    }
  }

  /**
   * Drops cached tool-call details for one session, or every session when
   * `sessionId` is omitted (turn settlement, cancellation, session close).
   */
  clearToolCalls(sessionId?: string): void {
    if (sessionId === undefined) {
      this.toolCalls.clear();
      this.toolCallCount = 0;
      return;
    }
    const sessionCalls = this.toolCalls.get(sessionId);
    if (sessionCalls === undefined) return;
    this.toolCallCount -= sessionCalls.size;
    if (this.toolCallCount < 0) this.toolCallCount = 0;
    this.toolCalls.delete(sessionId);
  }

  private evictOldestToolCall(): boolean {
    let oldestSession: string | undefined;
    let oldestToolCallId: string | undefined;
    let oldestSequence = Number.POSITIVE_INFINITY;
    for (const [sessionId, sessionCalls] of this.toolCalls) {
      for (const [toolCallId, entry] of sessionCalls) {
        if (entry.sequence < oldestSequence) {
          oldestSequence = entry.sequence;
          oldestSession = sessionId;
          oldestToolCallId = toolCallId;
        }
      }
    }
    if (oldestSession === undefined || oldestToolCallId === undefined) return false;
    const sessionCalls = this.toolCalls.get(oldestSession);
    if (sessionCalls === undefined) return false;
    if (sessionCalls.delete(oldestToolCallId)) {
      this.toolCallCount -= 1;
    }
    if (sessionCalls.size === 0) this.toolCalls.delete(oldestSession);
    return true;
  }

  private takeCachedToolCall(
    sessionId: string,
    toolCallId: string,
  ): CachedToolCall | undefined {
    const sessionCalls = this.toolCalls.get(sessionId);
    if (sessionCalls === undefined) return undefined;
    const cached = sessionCalls.get(toolCallId);
    if (cached === undefined) return undefined;
    sessionCalls.delete(toolCallId);
    this.toolCallCount -= 1;
    if (sessionCalls.size === 0) this.toolCalls.delete(sessionId);
    return cached;
  }

  /**
   * Reverse-request handler entry point: enqueue, apply policy, answer once.
   * The returned promise always resolves so the agent is never deadlocked.
   */
  async request(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const outcome = await this.enqueue(params);
    return toRequestPermissionResponse(outcome);
  }

  /** FIFO view of the queue (Map insertion order). */
  list(): readonly PendingPermission[] {
    return [...this.pending.values()].map((record) => record.permission);
  }

  /**
   * Resolves with the outcome once the request settles; settled ids keep
   * resolving for a bounded history. Unknown ids reject.
   */
  async waitForAnswer(requestId: string): Promise<PermissionOutcome> {
    const record = this.pending.get(requestId);
    if (record !== undefined) return record.promise;
    const outcome = this.settled.get(requestId);
    if (outcome !== undefined) return outcome;
    throw new PermissionError(`unknown permission request: ${requestId}`);
  }

  /**
   * Interactive answer path. `"cancelled"` answers cancelled without option
   * validation; otherwise the option must be one the agent offered. A reject
   * option maps to `cancelled` (vibe treats it as DENY).
   */
  answer(requestId: string, answer: PermissionAnswer): PermissionOutcome {
    const record = this.pending.get(requestId);
    if (record === undefined) {
      throw new PermissionError(`unknown or already resolved permission request: ${requestId}`);
    }
    if (answer === "cancelled") {
      const cancelled: PermissionOutcome = { kind: "cancelled" };
      this.finish(record, cancelled);
      return cancelled;
    }
    const option = record.permission.options.find((candidate) => candidate.optionId === answer);
    if (option === undefined) {
      throw new PermissionError(
        `option '${answer}' is not offered by permission request ${requestId}`,
      );
    }
    const rejected = classifyOption(option.optionId) === "reject" || option.kind === "reject_once";
    const outcome: PermissionOutcome = rejected
      ? { kind: "cancelled" }
      : { kind: "selected", optionId: option.optionId };
    this.finish(record, outcome);
    return outcome;
  }

  /** Denies every pending request (session cancel, shutdown, connection loss). */
  cancelAllPending(reason: PermissionCancelReason): number {
    const records = [...this.pending.values()];
    for (const record of records) {
      this.finish(record, { kind: "cancelled" });
    }
    // A cancelled turn cannot issue further permission requests for the
    // tool calls it streamed; drop the per-session enrichment cache.
    this.clearToolCalls();
    this.logger?.info("cancelled pending permission requests", {
      reason,
      count: records.length,
    });
    return records.length;
  }

  subscribe(listener: PermissionManagerListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private enqueue(params: RequestPermissionRequest): Promise<PermissionOutcome> {
    const permission = this.buildPending(params);
    const record = createRecord(permission);
    this.pending.set(permission.id, record);
    this.startTimer(record);

    // The record is queued before the event so a listener may answer
    // synchronously from inside its handler.
    this.emit({ type: "request", request: permission });

    const decision = this.decide(permission);
    if (decision !== null) this.finish(record, decision);
    return record.promise;
  }

  private buildPending(params: RequestPermissionRequest): PendingPermission {
    const rawToolCall = asRecord(params.toolCall) ?? {};
    const cached = this.takeCachedToolCall(
      params.sessionId,
      params.toolCall.toolCallId,
    );
    const meta = asRecord(rawToolCall["_meta"]);
    const metaToolName = nonEmptyString(meta?.["tool_name"]);
    const requestToolName = nonEmptyString(rawToolCall["name"]);
    const requestName = metaToolName ?? requestToolName;
    const requestTitle = nonEmptyString(params.toolCall.title);
    const requestKind = nonEmptyString(params.toolCall.kind);
    const requestRawInput = rawToolCall["rawInput"];
    const cachedRawInput =
      requestName !== undefined &&
      cached?.name !== undefined &&
      requestName !== cached.name
        ? undefined
        : cached?.rawInput;
    const rawInput =
      requestRawInput !== undefined && requestRawInput !== null
        ? requestRawInput
        : cachedRawInput;
    const toolCall: PermissionToolCallSummary = {
      toolCallId: toToolCallId(params.toolCall.toolCallId),
      title: requestTitle ?? cached?.title ?? params.toolCall.toolCallId,
      // `_meta.tool_name` is the normalized runtime name and wins over the
      // top-level display `name`, matching observeUpdate().
      name: requestName ?? cached?.name ?? null,
      kind: requestKind ?? cached?.kind ?? "other",
      ...(rawInput === undefined ? {} : { rawInput }),
    };
    const options = params.options.map((option) => ({
      optionId: option.optionId,
      name: option.name,
      kind: option.kind,
    }));
    const id = `perm-${(this.counter += 1)}`;
    return {
      id,
      sessionId: toSessionId(params.sessionId),
      toolCall,
      options,
      dangerous: isDangerousRequest({ toolCall, options }),
      receivedAt: Date.now(),
    };
  }

  /**
   * Policy decision for requests nobody has answered yet. `null` means "wait
   * for an explicit answer". Dangerous requests always take that path unless no
   * interactive listener exists at all, in which case they are denied.
   */
  private decide(permission: PendingPermission): PermissionOutcome | null {
    if (this.listeners.size === 0) return { kind: "cancelled" };
    if (permission.dangerous) return null;
    if (this.policy.defaultMode === "reject") return { kind: "cancelled" };
    if (this.policy.defaultMode === "allow") {
      const optionId = pickAutoAllowOption(permission.options);
      return optionId === null ? null : { kind: "selected", optionId };
    }
    return null;
  }

  private startTimer(record: PendingRecord): void {
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) return;
    const timer = setTimeout(() => {
      record.timer = null;
      if (record.settled) return;
      this.emit({ type: "timeout", requestId: record.permission.id });
      this.logger?.warn("permission request timed out", {
        requestId: record.permission.id,
        timeoutMs: this.timeoutMs,
      });
      this.finish(record, { kind: "cancelled" });
    }, this.timeoutMs);
    // A pending prompt must not keep the process alive on its own.
    timer.unref();
    record.timer = timer;
  }

  private finish(record: PendingRecord, outcome: PermissionOutcome): void {
    if (record.settled) return;
    record.settled = true;
    if (record.timer !== null) {
      clearTimeout(record.timer);
      record.timer = null;
    }
    this.pending.delete(record.permission.id);
    this.rememberSettled(record.permission.id, outcome);
    this.emit({ type: "resolved", requestId: record.permission.id, outcome });
    record.resolve(outcome);
  }

  private rememberSettled(requestId: string, outcome: PermissionOutcome): void {
    this.settled.set(requestId, outcome);
    while (this.settled.size > SETTLED_HISTORY_LIMIT) {
      const oldest = this.settled.keys().next();
      if (oldest.done === true) return;
      this.settled.delete(oldest.value);
    }
  }

  private emit(event: PermissionManagerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.logger?.error("permission listener failed", {
          event: event.type,
          reason: String(error),
        });
      }
    }
  }
}
