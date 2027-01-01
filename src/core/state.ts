/**
 * View model shared between the state manager and its consumers
 * (docs/architecture.md section 8). This is the frozen boundary: the
 * reducer produces these values and consumers only render them.
 *
 * Invariants (enforced by the reducer in src/state, not by these types):
 * - finalized history is append-only and objects are never mutated;
 * - at most one message is unfinalized and it lives in `tail`;
 * - segment ids are stable across updates;
 * - every value is JSON-serializable (no functions, no Date, no class instances);
 * - unknown data is preserved, never dropped.
 */

import type { CapabilityLedger } from "./capabilities.js";
import type { PendingPermission } from "./permissions.js";
import type {
  AgentInfo,
  AvailableCommand,
  ConfigOption,
  SessionId,
  SessionSummary,
  StopReason,
  ToolCallId,
  ToolCallLocation,
  ToolCallStatus,
  ToolKind,
  Usage,
} from "./types.js";

export type ConnectionStatus =
  | "idle"
  | "starting"
  | "initializing"
  | "ready"
  | "closing"
  | "closed"
  | "failed";

export type SegmentKind =
  | "text"
  | "reasoning"
  | "toolcall"
  | "diff"
  | "plan"
  | "error"
  | "notice"
  | "unknown";

export interface SegmentBase {
  /** Stable across updates so consumers can patch instead of re-render. */
  readonly id: string;
  readonly kind: SegmentKind;
  /** False only while the segment sits inside the streaming tail. */
  readonly finalized: boolean;
}

export interface TextSegment extends SegmentBase {
  readonly kind: "text";
  readonly text: string;
  readonly truncated: boolean;
}

export interface ReasoningSegment extends SegmentBase {
  readonly kind: "reasoning";
  readonly text: string;
}

export interface ToolCallSegment extends SegmentBase {
  readonly kind: "toolcall";
  readonly toolCallId: ToolCallId;
  readonly title: string;
  readonly name: string | null;
  readonly toolKind: ToolKind;
  readonly status: ToolCallStatus;
  readonly locations: readonly ToolCallLocation[];
  readonly rawInput: unknown;
  /** Capped excerpt of tool output; full output stays in the log. */
  readonly outputExcerpt: string;
  readonly terminalId: string | null;
}

export interface DiffSegment extends SegmentBase {
  readonly kind: "diff";
  readonly toolCallId: ToolCallId;
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
  readonly added: number;
  readonly removed: number;
}

export interface PlanEntry {
  readonly content: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly priority: "low" | "medium" | "high";
}

export interface PlanSegment extends SegmentBase {
  readonly kind: "plan";
  readonly entries: readonly PlanEntry[];
}

export interface ErrorSegment extends SegmentBase {
  readonly kind: "error";
  /** JSON-RPC error code when the failure came from the wire. */
  readonly code: number | null;
  readonly message: string;
  readonly fatal: boolean;
}

export interface NoticeSegment extends SegmentBase {
  readonly kind: "notice";
  /** Open enum: agent values are preserved verbatim. */
  readonly severity: string;
  readonly title: string;
  readonly description: string | null;
}

export interface UnknownSegment extends SegmentBase {
  readonly kind: "unknown";
  readonly tag: string;
  /** Preserved raw payload, never re-parsed. */
  readonly raw: unknown;
}

export type Segment =
  | TextSegment
  | ReasoningSegment
  | ToolCallSegment
  | DiffSegment
  | PlanSegment
  | ErrorSegment
  | NoticeSegment
  | UnknownSegment;

export type MessageRole = "user" | "agent" | "thought" | "system";

export interface MessageEntry {
  /** Agent messageId, or "local:<n>" for client-created rows. */
  readonly id: string;
  readonly role: MessageRole;
  readonly segments: readonly Segment[];
  readonly stopReason: StopReason | null;
  readonly createdAt: number;
}

export interface ConversationView {
  /** Append-only; finalized entries never change once sealed. */
  readonly finalized: readonly MessageEntry[];
  /** At most one streaming entry. */
  readonly tail: MessageEntry | null;
}

export interface UnknownUpdateRecord {
  readonly tag: string;
  readonly at: number;
}

/**
 * Context-window occupancy reported by a `usage_update` notification. Kept
 * separate from `Usage` (turn token totals) so no token count is fabricated.
 */
export interface ContextUsage {
  /** Tokens currently in the context window (`usage_update.used`). */
  readonly contextUsed: number;
  /** Total context window size in tokens (`usage_update.size`). */
  readonly contextSize: number;
  readonly cost: { readonly amount: number; readonly currency: string } | null;
}

/**
 * Latest usage report. Ephemeral: a new report REPLACES the previous one and
 * is never accumulated. `Usage` comes from a prompt-response token report,
 * `ContextUsage` from a `usage_update` notification; the two can alternate
 * within a turn, so consumers narrow on `'contextUsed' in usage`.
 */
export type UsageStatus = Usage | ContextUsage;

export interface ViewState {
  readonly connection: {
    readonly status: ConnectionStatus;
    readonly detail: string | null;
  };
  readonly agent: AgentInfo | null;
  readonly protocolVersion: 1 | null;
  readonly capabilities: CapabilityLedger | null;
  readonly projectDir: string;
  readonly sessions: readonly SessionSummary[];
  readonly activeSessionId: SessionId | null;
  readonly sessionTitle: string | null;
  readonly conversation: ConversationView;
  readonly toolCalls: Readonly<Record<string, ToolCallSegment>>;
  readonly plan: readonly PlanEntry[];
  readonly permissions: readonly PendingPermission[];
  readonly commands: readonly AvailableCommand[];
  readonly configOptions: readonly ConfigOption[];
  readonly usage: UsageStatus | null;
  readonly lastStopReason: StopReason | null;
  readonly unknownUpdates: readonly UnknownUpdateRecord[];
  readonly errors: readonly ErrorSegment[];
}
