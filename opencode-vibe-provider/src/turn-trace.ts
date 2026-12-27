/**
 * Per-turn reuse/rebuild diagnostics for the provider's persistent sessions.
 *
 * The trace is deliberately narrow: a fixed reason/outcome vocabulary, a
 * fixed duration bucket, a bounded in-memory ring for RPC, and an optional
 * append-only JSONL file named by VIBE_ACP_DEBUG (absolute path only).
 * Records contain no prompt text, paths, session ids, model/config values,
 * error text or environment values. File I/O is fail-open: a bad path or a
 * write failure disables the file after one warning and never affects a turn.
 */

import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { SessionUpdateEvent } from "vibe-acp-client/vibe";

export const TURN_REASONS = [
  "reused",
  "adopted_prewarm",
  "created_initial",
  "resumed_loaded",
  "rebuilt_transcript_diverged",
  "rebuilt_history_unplaced",
  "rebuilt_load_failed",
  "rebuilt_fork_fallback",
  "continued_parked",
  "refused_unproven",
  "refused_stale",
] as const;

export type TurnReason = (typeof TURN_REASONS)[number];

export const TURN_OUTCOMES = ["ok", "failed", "aborted", "refused"] as const;

export type TurnOutcome = (typeof TURN_OUTCOMES)[number];

export const TURN_DURATION_BUCKETS = [
  "under_100ms",
  "under_1s",
  "under_10s",
  "over_10s",
] as const;

export type TurnDurationBucket = (typeof TURN_DURATION_BUCKETS)[number];

export const TURN_TRACE_VERSION = 1;
export const TURN_RING_LIMIT = 50;
export const DEFAULT_TRACE_MAX_BYTES = 1024 * 1024;
export const DEBUG_TRACE_ENV = "VIBE_ACP_DEBUG";
export const PERF_TRACE_ENV = "VIBE_ACP_PERF_TRACE";
export const PERF_RING_LIMIT = 200;

export const PERF_DISCOVERY_KINDS = ["ok", "placeholder"] as const;
export type PerfDiscoveryKind = (typeof PERF_DISCOVERY_KINDS)[number];

export const PERF_SPARE_EVENTS = [
  "warm_start",
  "warm_ready",
  "warm_failed",
  "warm_discarded",
  "disposed",
] as const;
export type PerfSpareEvent = (typeof PERF_SPARE_EVENTS)[number];

export const PERF_SPARE_STATES = [
  "not_needed",
  "adopted_ready",
  "adopted_warming",
  "warming_bypassed_match",
  "warming_bypassed_mismatch",
  "warming_lost_race",
  "warming_failed",
  "cold_no_spare",
  "cold_cwd_mismatch",
  "cold_dead_spare",
  "prestart_disabled",
] as const;
export type PerfSpareState = (typeof PERF_SPARE_STATES)[number];

export const PERF_SESSION_OPEN_KINDS = [
  "reused",
  "create",
  "load",
  "load_then_create",
  "none",
] as const;
export type PerfSessionOpenKind = (typeof PERF_SESSION_OPEN_KINDS)[number];

export const PERF_EVENT_CATEGORIES = [
  "none",
  "text",
  "thought",
  "tool_call",
  "tool_call_update",
  "plan",
  "usage",
  "config_option_update",
  "session_info",
  "other",
] as const;
export type PerfEventCategory = (typeof PERF_EVENT_CATEGORIES)[number];

export const PERF_TURN_PATHS = ["persistent", "ephemeral"] as const;
export type PerfTurnPath = (typeof PERF_TURN_PATHS)[number];

export const PERF_TURN_OUTCOMES = [...TURN_OUTCOMES, "parked"] as const;
export type PerfTurnOutcome = (typeof PERF_TURN_OUTCOMES)[number];

export const PERF_TURN_REASONS = [...TURN_REASONS, "ephemeral", "unknown"] as const;
export type PerfTurnReason = (typeof PERF_TURN_REASONS)[number];

export interface SetupPerfInput {
  readonly kind: "setup";
  readonly discoveryKind: PerfDiscoveryKind;
  readonly formsMs: number;
  readonly bridgeMs: number;
  readonly discoveryMs: number;
  readonly catalogPublishMs: number;
  readonly totalMs: number;
}

export interface SparePerfInput {
  readonly kind: "spare";
  readonly event: PerfSpareEvent;
  readonly durationMs: number;
}

export interface TurnPerfInput {
  readonly kind: "turn";
  readonly path: PerfTurnPath;
  readonly reason: PerfTurnReason;
  readonly outcome: PerfTurnOutcome;
  readonly spareState: PerfSpareState;
  readonly replacementSpareTriggered: boolean;
  readonly sessionOpenKind: PerfSessionOpenKind;
  readonly semaphoreWaitMs: number;
  readonly queueWaitMs: number;
  readonly storeLoadMs: number;
  readonly childSpawnInitMs: number;
  readonly sessionOpenMs: number;
  readonly agentResetWrites: number;
  readonly modelWrites: number;
  readonly thinkingWrites: number;
  readonly configWriteMs: number;
  readonly allowanceCheckCount: number;
  readonly allowanceCheckMs: number;
  readonly preDispatchPersistMs: number;
  readonly promptDispatchToFirstEventMs: number | null;
  readonly firstEventCategory: PerfEventCategory;
  readonly promptDispatchToFirstTextMs: number | null;
  readonly firstTextToForwardMs: number | null;
  readonly promptDispatchToDoneMs: number | null;
  readonly postSettlePersistMs: number;
  readonly totalMs: number;
}

export type PerfRecordInput = SetupPerfInput | SparePerfInput | TurnPerfInput;

export type SetupPerfRecord = SetupPerfInput & {
  readonly v: typeof TURN_TRACE_VERSION;
  readonly seq: number;
};

export type SparePerfRecord = SparePerfInput & {
  readonly v: typeof TURN_TRACE_VERSION;
  readonly seq: number;
};

export type TurnPerfRecord = TurnPerfInput & {
  readonly v: typeof TURN_TRACE_VERSION;
  readonly seq: number;
};

export type PerfRecord = SetupPerfRecord | SparePerfRecord | TurnPerfRecord;

export interface TurnTraceRecord {
  readonly v: typeof TURN_TRACE_VERSION;
  readonly seq: number;
  readonly reason: TurnReason;
  readonly outcome: TurnOutcome;
  readonly durationBucket: TurnDurationBucket;
}

export interface TurnTraceInput {
  readonly reason: TurnReason;
  readonly outcome: TurnOutcome;
  readonly durationMs: number;
}

export interface TurnTraceSink {
  record(input: TurnTraceInput): void;
  readonly perfEnabled?: boolean;
  recordPerf?(input: PerfRecordInput): void;
}

export interface TurnTraceOptions {
  readonly path?: string;
  readonly ringLimit?: number;
  readonly maxBytes?: number;
  readonly onWarning?: (message: string) => void;
  readonly onRecord?: (record: TurnTraceRecord) => void;
  readonly perfEnabled?: boolean;
  readonly perfPath?: string;
  readonly perfRingLimit?: number;
  readonly onPerfRecord?: (record: PerfRecord) => void;
}

const MAX_SEQ = 1_000_000_000;

export function durationBucket(durationMs: number): TurnDurationBucket {
  if (!Number.isFinite(durationMs) || durationMs < 100) return "under_100ms";
  if (durationMs < 1_000) return "under_1s";
  if (durationMs < 10_000) return "under_10s";
  return "over_10s";
}

export function tracePathFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const raw = env[DEBUG_TRACE_ENV];
  return raw === undefined || raw.length === 0 ? undefined : raw;
}

export function perfTraceConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly perfEnabled: boolean; readonly perfPath?: string } {
  const raw = env[PERF_TRACE_ENV]?.trim();
  if (raw === undefined || raw.length === 0) return { perfEnabled: false };
  const lower = raw.toLowerCase();
  if (lower === "0" || lower === "false" || lower === "off") return { perfEnabled: false };
  if (lower === "1" || lower === "true" || lower === "memory") return { perfEnabled: true };
  return { perfEnabled: true, perfPath: raw };
}

export function roundPerfMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms * 1_000) / 1_000;
}

export function classifySessionUpdate(
  event: SessionUpdateEvent,
): Exclude<PerfEventCategory, "none"> {
  const update = event.update as unknown as Record<string, unknown>;
  switch (update["sessionUpdate"]) {
    case "agent_message_chunk":
      return "text";
    case "agent_thought_chunk":
      return "thought";
    case "tool_call":
      return "tool_call";
    case "tool_call_update":
      return "tool_call_update";
    case "plan":
    case "plan_update":
      return "plan";
    case "usage_update":
      return "usage";
    case "config_option_update":
      return "config_option_update";
    case "session_info_update":
      return "session_info";
    default:
      return "other";
  }
}

export function isNonEmptyTextUpdate(event: SessionUpdateEvent): boolean {
  const update = event.update as unknown as Record<string, unknown>;
  if (update["sessionUpdate"] !== "agent_message_chunk") return false;
  const content = update["content"] as Record<string, unknown> | undefined;
  return (
    typeof content === "object" &&
    content !== null &&
    content["type"] === "text" &&
    typeof content["text"] === "string" &&
    content["text"].length > 0
  );
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNullableNonNegativeNumber(value: unknown): value is number | null {
  return value === null || isNonNegativeNumber(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const SETUP_PERF_KEYS = [
  "v",
  "seq",
  "kind",
  "discoveryKind",
  "formsMs",
  "bridgeMs",
  "discoveryMs",
  "catalogPublishMs",
  "totalMs",
] as const;

const SPARE_PERF_KEYS = ["v", "seq", "kind", "event", "durationMs"] as const;

const TURN_PERF_KEYS = [
  "v",
  "seq",
  "kind",
  "path",
  "reason",
  "outcome",
  "spareState",
  "replacementSpareTriggered",
  "sessionOpenKind",
  "semaphoreWaitMs",
  "queueWaitMs",
  "storeLoadMs",
  "childSpawnInitMs",
  "sessionOpenMs",
  "agentResetWrites",
  "modelWrites",
  "thinkingWrites",
  "configWriteMs",
  "allowanceCheckCount",
  "allowanceCheckMs",
  "preDispatchPersistMs",
  "promptDispatchToFirstEventMs",
  "firstEventCategory",
  "promptDispatchToFirstTextMs",
  "firstTextToForwardMs",
  "promptDispatchToDoneMs",
  "postSettlePersistMs",
  "totalMs",
] as const;

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record);
  if (keys.length !== expected.length) return false;
  for (const key of expected) {
    if (!(key in record)) return false;
  }
  return true;
}

export function isPerfRecord(value: unknown): value is PerfRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record["v"] !== TURN_TRACE_VERSION) return false;
  const seq = record["seq"];
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || seq > MAX_SEQ) {
    return false;
  }
  switch (record["kind"]) {
    case "setup":
      return (
        hasExactKeys(record, SETUP_PERF_KEYS) &&
        typeof record["discoveryKind"] === "string" &&
        (PERF_DISCOVERY_KINDS as readonly string[]).includes(record["discoveryKind"]) &&
        isNonNegativeNumber(record["formsMs"]) &&
        isNonNegativeNumber(record["bridgeMs"]) &&
        isNonNegativeNumber(record["discoveryMs"]) &&
        isNonNegativeNumber(record["catalogPublishMs"]) &&
        isNonNegativeNumber(record["totalMs"])
      );
    case "spare":
      return (
        hasExactKeys(record, SPARE_PERF_KEYS) &&
        typeof record["event"] === "string" &&
        (PERF_SPARE_EVENTS as readonly string[]).includes(record["event"]) &&
        isNonNegativeNumber(record["durationMs"])
      );
    case "turn":
      return (
        hasExactKeys(record, TURN_PERF_KEYS) &&
        typeof record["path"] === "string" &&
        (PERF_TURN_PATHS as readonly string[]).includes(record["path"]) &&
        typeof record["reason"] === "string" &&
        (PERF_TURN_REASONS as readonly string[]).includes(record["reason"]) &&
        typeof record["outcome"] === "string" &&
        (PERF_TURN_OUTCOMES as readonly string[]).includes(record["outcome"]) &&
        typeof record["spareState"] === "string" &&
        (PERF_SPARE_STATES as readonly string[]).includes(record["spareState"]) &&
        typeof record["replacementSpareTriggered"] === "boolean" &&
        typeof record["sessionOpenKind"] === "string" &&
        (PERF_SESSION_OPEN_KINDS as readonly string[]).includes(record["sessionOpenKind"]) &&
        isNonNegativeNumber(record["semaphoreWaitMs"]) &&
        isNonNegativeNumber(record["queueWaitMs"]) &&
        isNonNegativeNumber(record["storeLoadMs"]) &&
        isNonNegativeNumber(record["childSpawnInitMs"]) &&
        isNonNegativeNumber(record["sessionOpenMs"]) &&
        isNonNegativeInt(record["agentResetWrites"]) &&
        isNonNegativeInt(record["modelWrites"]) &&
        isNonNegativeInt(record["thinkingWrites"]) &&
        isNonNegativeNumber(record["configWriteMs"]) &&
        isNonNegativeInt(record["allowanceCheckCount"]) &&
        isNonNegativeNumber(record["allowanceCheckMs"]) &&
        isNonNegativeNumber(record["preDispatchPersistMs"]) &&
        isNullableNonNegativeNumber(record["promptDispatchToFirstEventMs"]) &&
        typeof record["firstEventCategory"] === "string" &&
        (PERF_EVENT_CATEGORIES as readonly string[]).includes(record["firstEventCategory"]) &&
        isNullableNonNegativeNumber(record["promptDispatchToFirstTextMs"]) &&
        isNullableNonNegativeNumber(record["firstTextToForwardMs"]) &&
        isNullableNonNegativeNumber(record["promptDispatchToDoneMs"]) &&
        isNonNegativeNumber(record["postSettlePersistMs"]) &&
        isNonNegativeNumber(record["totalMs"])
      );
    default:
      return false;
  }
}

export function parsePerfRecordLine(line: string): PerfRecord | null {
  if (line.trim().length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  return isPerfRecord(value) ? value : null;
}

function normalizePerfInput(seq: number, input: PerfRecordInput): PerfRecord {
  switch (input.kind) {
    case "setup":
      return {
        v: TURN_TRACE_VERSION,
        seq,
        kind: "setup",
        discoveryKind: input.discoveryKind,
        formsMs: roundPerfMs(input.formsMs),
        bridgeMs: roundPerfMs(input.bridgeMs),
        discoveryMs: roundPerfMs(input.discoveryMs),
        catalogPublishMs: roundPerfMs(input.catalogPublishMs),
        totalMs: roundPerfMs(input.totalMs),
      };
    case "spare":
      return {
        v: TURN_TRACE_VERSION,
        seq,
        kind: "spare",
        event: input.event,
        durationMs: roundPerfMs(input.durationMs),
      };
    case "turn":
      return {
        v: TURN_TRACE_VERSION,
        seq,
        kind: "turn",
        path: input.path,
        reason: input.reason,
        outcome: input.outcome,
        spareState: input.spareState,
        replacementSpareTriggered: input.replacementSpareTriggered,
        sessionOpenKind: input.sessionOpenKind,
        semaphoreWaitMs: roundPerfMs(input.semaphoreWaitMs),
        queueWaitMs: roundPerfMs(input.queueWaitMs),
        storeLoadMs: roundPerfMs(input.storeLoadMs),
        childSpawnInitMs: roundPerfMs(input.childSpawnInitMs),
        sessionOpenMs: roundPerfMs(input.sessionOpenMs),
        agentResetWrites: Math.max(0, Math.floor(input.agentResetWrites)),
        modelWrites: Math.max(0, Math.floor(input.modelWrites)),
        thinkingWrites: Math.max(0, Math.floor(input.thinkingWrites)),
        configWriteMs: roundPerfMs(input.configWriteMs),
        allowanceCheckCount: Math.max(0, Math.floor(input.allowanceCheckCount)),
        allowanceCheckMs: roundPerfMs(input.allowanceCheckMs),
        preDispatchPersistMs: roundPerfMs(input.preDispatchPersistMs),
        promptDispatchToFirstEventMs:
          input.promptDispatchToFirstEventMs === null
            ? null
            : roundPerfMs(input.promptDispatchToFirstEventMs),
        firstEventCategory: input.firstEventCategory,
        promptDispatchToFirstTextMs:
          input.promptDispatchToFirstTextMs === null
            ? null
            : roundPerfMs(input.promptDispatchToFirstTextMs),
        firstTextToForwardMs:
          input.firstTextToForwardMs === null ? null : roundPerfMs(input.firstTextToForwardMs),
        promptDispatchToDoneMs:
          input.promptDispatchToDoneMs === null
            ? null
            : roundPerfMs(input.promptDispatchToDoneMs),
        postSettlePersistMs: roundPerfMs(input.postSettlePersistMs),
        totalMs: roundPerfMs(input.totalMs),
      };
  }
}

export function isTurnTraceRecord(value: unknown): value is TurnTraceRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 5) return false;
  for (const key of ["v", "seq", "reason", "outcome", "durationBucket"]) {
    if (!(key in record)) return false;
  }
  if (record["v"] !== TURN_TRACE_VERSION) return false;
  const seq = record["seq"];
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || seq > MAX_SEQ) {
    return false;
  }
  return (
    typeof record["reason"] === "string" &&
    (TURN_REASONS as readonly string[]).includes(record["reason"]) &&
    typeof record["outcome"] === "string" &&
    (TURN_OUTCOMES as readonly string[]).includes(record["outcome"]) &&
    typeof record["durationBucket"] === "string" &&
    (TURN_DURATION_BUCKETS as readonly string[]).includes(record["durationBucket"])
  );
}

export function parseTurnTraceLine(line: string): TurnTraceRecord | null {
  if (line.trim().length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    return null;
  }
  return isTurnTraceRecord(value) ? value : null;
}

export class TurnTrace implements TurnTraceSink {
  readonly perfEnabled: boolean;
  private readonly ring: TurnTraceRecord[] = [];
  private readonly ringLimit: number;
  private readonly maxBytes: number;
  private readonly path: string | undefined;
  private readonly onWarning: ((message: string) => void) | undefined;
  private readonly onRecord: ((record: TurnTraceRecord) => void) | undefined;
  private readonly perfRing: PerfRecord[] = [];
  private readonly perfRingLimit: number;
  private readonly perfPath: string | undefined;
  private readonly onPerfRecord: ((record: PerfRecord) => void) | undefined;
  private seq = 0;
  private perfSeq = 0;
  private fd: number | null = null;
  private fileDisabled = false;
  private warned = false;
  private perfFd: number | null = null;
  private perfFileDisabled = false;
  private perfWarned = false;

  constructor(options: TurnTraceOptions = {}) {
    this.ringLimit = Math.max(1, Math.floor(options.ringLimit ?? TURN_RING_LIMIT));
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_TRACE_MAX_BYTES));
    this.onWarning = options.onWarning;
    this.onRecord = options.onRecord;
    this.perfRingLimit = Math.max(1, Math.floor(options.perfRingLimit ?? PERF_RING_LIMIT));
    this.onPerfRecord = options.onPerfRecord;
    const raw = options.path;
    if (raw !== undefined && raw.length > 0 && !isAbsolute(raw)) {
      this.path = undefined;
      this.fileDisabled = true;
      this.warn("trace: VIBE_ACP_DEBUG must be an absolute path; file trace disabled");
    } else {
      this.path = raw !== undefined && raw.length > 0 ? raw : undefined;
    }
    const rawPerf = options.perfPath;
    this.perfEnabled =
      options.perfEnabled === true || (rawPerf !== undefined && rawPerf.length > 0);
    if (rawPerf !== undefined && rawPerf.length > 0 && !isAbsolute(rawPerf)) {
      this.perfPath = undefined;
      this.perfFileDisabled = true;
      this.warnPerf(
        "trace: VIBE_ACP_PERF_TRACE must be an absolute path or '1'/'memory'; perf file trace disabled",
      );
    } else {
      this.perfPath = rawPerf !== undefined && rawPerf.length > 0 ? rawPerf : undefined;
    }
  }

  record(input: TurnTraceInput): TurnTraceRecord {
    this.seq = this.seq >= MAX_SEQ ? 1 : this.seq + 1;
    const record: TurnTraceRecord = {
      v: TURN_TRACE_VERSION,
      seq: this.seq,
      reason: input.reason,
      outcome: input.outcome,
      durationBucket: durationBucket(input.durationMs),
    };
    this.ring.push(record);
    if (this.ring.length > this.ringLimit) this.ring.shift();
    try {
      this.onRecord?.(record);
    } catch {
      // An optional observer costs the event, never the turn.
    }
    this.write(record);
    return record;
  }

  recordPerf(input: PerfRecordInput): PerfRecord | null {
    if (!this.perfEnabled) return null;
    this.perfSeq = this.perfSeq >= MAX_SEQ ? 1 : this.perfSeq + 1;
    const record = normalizePerfInput(this.perfSeq, input);
    this.perfRing.push(record);
    if (this.perfRing.length > this.perfRingLimit) this.perfRing.shift();
    try {
      this.onPerfRecord?.(record);
    } catch {
      // An optional observer costs the event, never the turn.
    }
    this.writePerf(record);
    return record;
  }

  list(): readonly TurnTraceRecord[] {
    return [...this.ring];
  }

  listPerf(): readonly PerfRecord[] {
    return [...this.perfRing];
  }

  async flush(): Promise<void> {
    if (this.fd !== null) {
      const fd = this.fd;
      this.fd = null;
      try {
        closeSync(fd);
      } catch {
        // Best effort: the OS closes on exit anyway.
      }
    }
    if (this.perfFd !== null) {
      const fd = this.perfFd;
      this.perfFd = null;
      try {
        closeSync(fd);
      } catch {
        // Best effort: the OS closes on exit anyway.
      }
    }
  }

  private write(record: TurnTraceRecord): void {
    if (this.path === undefined || this.fileDisabled) return;
    try {
      if (this.fd === null) {
        mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
        this.fd = openSync(this.path, "a", 0o600);
      }
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      if (fstatSync(this.fd).size + bytes > this.maxBytes) {
        this.disable("trace: file trace disabled at its size cap");
        return;
      }
      writeSync(this.fd, line, null, "utf8");
    } catch {
      this.disable("trace: file trace disabled after an I/O failure");
    }
  }

  private writePerf(record: PerfRecord): void {
    if (this.perfPath === undefined || this.perfFileDisabled) return;
    try {
      if (this.perfFd === null) {
        mkdirSync(dirname(this.perfPath), { recursive: true, mode: 0o700 });
        this.perfFd = openSync(this.perfPath, "a", 0o600);
      }
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line, "utf8");
      if (fstatSync(this.perfFd).size + bytes > this.maxBytes) {
        this.disablePerf("trace: perf file trace disabled at its size cap");
        return;
      }
      writeSync(this.perfFd, line, null, "utf8");
    } catch {
      this.disablePerf("trace: perf file trace disabled after an I/O failure");
    }
  }

  private disable(message: string): void {
    this.fileDisabled = true;
    const fd = this.fd;
    this.fd = null;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best effort.
      }
    }
    this.warn(message);
  }

  private disablePerf(message: string): void {
    this.perfFileDisabled = true;
    const fd = this.perfFd;
    this.perfFd = null;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best effort.
      }
    }
    this.warnPerf(message);
  }

  private warn(message: string): void {
    if (this.warned) return;
    this.warned = true;
    try {
      this.onWarning?.(message);
    } catch {
      // A warning surface failure cannot fail a turn.
    }
  }

  private warnPerf(message: string): void {
    if (this.perfWarned) return;
    this.perfWarned = true;
    try {
      this.onWarning?.(message);
    } catch {
      // A warning surface failure cannot fail a turn.
    }
  }
}

export function createTurnTrace(options: TurnTraceOptions = {}): TurnTrace {
  return new TurnTrace(options);
}
