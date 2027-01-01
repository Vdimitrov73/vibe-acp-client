/**
 * Permission request/answer types (docs/architecture.md 7.7).
 *
 * Option ids and kinds belong to the agent and are always rendered
 * dynamically; there is no fixed allow-list of ids in this codebase.
 */

import type { SessionId, ToolCallId } from "./types.js";

/** Agent-owned id; opaque to us. */
export type PermissionOptionId = string;

export interface PermissionOption {
  readonly optionId: PermissionOptionId;
  readonly name: string;
  /** Agent value preserved verbatim (allow_once, allow_always, reject_once, ...). */
  readonly kind: string;
}

export interface PermissionToolCallSummary {
  readonly toolCallId: ToolCallId;
  readonly title: string;
  readonly name: string | null;
  /** Agent-provided kind string, preserved verbatim. */
  readonly kind: string;
  /**
   * The agent's raw tool input when it carried one (F4): bridges extract
   * structured resources (path/command/URL) from named fields instead of
   * matching policy against the prose title. Request-scoped; never logged
   * by the core.
   */
  readonly rawInput?: unknown;
}

/** The request as it arrives from the agent. */
export interface PermissionRequest {
  readonly sessionId: SessionId;
  readonly toolCall: PermissionToolCallSummary;
  readonly options: readonly PermissionOption[];
}

/** A queued request awaiting the user. */
export interface PendingPermission extends PermissionRequest {
  readonly id: string;
  /** Client-side classification; dangerous requests always ask. */
  readonly dangerous: boolean;
  readonly receivedAt: number;
}

export type PermissionOutcome =
  | { readonly kind: "selected"; readonly optionId: PermissionOptionId }
  | { readonly kind: "cancelled" }
  | { readonly kind: "timeout" };

/** What the UI hands back: an agent option id, or an explicit cancel. */
export type PermissionAnswer = PermissionOptionId | "cancelled";
