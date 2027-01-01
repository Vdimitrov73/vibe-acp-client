/**
 * Persistent Vibe sessions keyed by OpenCode session ID (Tier 2 + Phase 2
 * durability, R11+R13).
 *
 * One facade agent + ACP session per OpenCode session, reused across turns:
 * the first turn seeds it with the full flattened conversation, later turns
 * deliver only undelivered user messages. Delivery lineage is a per-message
 * canonical prompt fingerprint (rendered text + ordered image identities),
 * persisted in versioned session rows (store.ts) alongside the Vibe session
 * id, journal count, usage baseline and spend - ids, counts, hashes and
 * image references only, never message text. Image payloads live in a
 * content-addressed attachment store (attachments.ts); a prompt is never
 * replayed without its original attachments.
 *
 * Failure rules (positive-only reconciliation):
 * - An inflight marker (delivery fingerprints, image refs, journal count
 *   before) is persisted BEFORE the prompt is dispatched; a persist
 *   failure refuses the turn with nothing sent.
 * - Acceptance (the first update that can only follow an accepted prompt)
 *   settles the marker on success. Pre-admission refusals (JSON-RPC
 *   -32600/-32601/-32602, the stale-turn message, allowance exhaustion)
 *   unmark: nothing ran, so the next turn redelivers.
 * - A stale-turn refusal (the reopened session still reports a turn
 *   running) cancels once and resends the identical prompt under bounded
 *   backoff, dropping the abandoned turn's updates meanwhile.
 * - Any other post-dispatch failure leaves the marker unverified: the
 *   child is retired and the next turn must prove delivery against a
 *   `session/load` replay (count + tail text) or the session refuses.
 *   Nothing is resent and no marker clears without that proof.
 *
 * Host compaction is mirrored as before: checkpoint scope is observed by
 * the compaction hook, the next turn asks Vibe to `/compact` once, then
 * delivers the swallowed messages ahead of the new ones.
 */

import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import type {
  LanguageModelV3Content,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import {
  ConfigOptionRejectedError,
  createVibeAgent,
  type ConfigOption,
  type PendingPermission,
  type PromptBlock,
  type SessionUpdateEvent,
  type VibeAgent,
  type VibeCoreOptions,
  type WorkspaceTrust,
} from "vibe-acp-client/vibe";
import {
  AttachmentStore,
  MAX_ATTACHMENT_STORE_BYTES,
  MAX_IMAGES_PER_PROMPT,
  type ImageRef,
} from "./attachments.js";
import type { BridgeResult, BridgeTool } from "./bridge.js";
import {
  ALLOWANCE_UNKNOWN_NOTICE,
  allowanceRefusal,
  allowanceResetPassed,
  allowanceUnknown,
  decideAllowance,
  isAllowanceExhausted,
  readBalance,
  spentPeriod,
  translatedAllowanceError,
  type Balance,
} from "./billing.js";
import { textLines, type CompactMessage } from "./compaction.js";
import {
  advance,
  isFreeModel,
  NOTHING,
  round6,
  type Price,
  type Spend,
} from "./cost.js";
import { resolveInstructionSources } from "./instructions.js";
import type { NoticeLevel } from "./notify.js";
import { createPermissionBridge, type PermissionAssertSource } from "./permission-bridge.js";
import {
  extractUserMessages,
  renderPromptSlice,
  fingerprintOf,
  promptToTask,
  agentResetOptionId,
  thinkingOptionId,
  type ExtractedImage,
} from "./prompt.js";
import {
  MemorySessionStore,
  type InflightRecord,
  type SessionRow,
  type SessionStore,
} from "./store.js";
import { TurnConverter } from "./stream.js";
import { resolveThinking } from "./thinking.js";
import { cleanTitle } from "./title.js";
import {
  classifySessionUpdate,
  isNonEmptyTextUpdate,
  type PerfEventCategory,
  type PerfSessionOpenKind,
  type PerfSpareState,
  type PerfTurnOutcome,
  type TurnOutcome,
  type TurnReason,
  type TurnTraceSink,
} from "./turn-trace.js";
import { EMPTY_USAGE, UsageTracker, type Counts } from "./usage.js";
import { readingFor } from "./cost.js";

const COMPACT_COMMAND = "/compact";
const CHECKPOINT_OPEN = "<conversation-checkpoint>";
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 50;
/** Pre-acceptance steers recorded per turn (N6 bound). */
const MAX_PENDING_STEERS = 16;
const RECOVERY_BACKOFF_MS = [250, 500, 1000, 2000, 4000] as const;
const PRE_ADMISSION_CODES = new Set([-32600, -32601, -32602]);

/** Updates that can only follow an accepted prompt (delivery evidence). */
const ACCEPTANCE_KINDS = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** Host tools Vibe already carries natively; never bridged (duplicates). */
const NATIVE_TOOL_NAMES = new Set([
  "bash", "shell", "read", "write", "edit", "patch", "multiedit", "apply_patch",
  "grep", "glob", "list", "webfetch", "websearch", "task",
]);

const TOOL_STEERS: Readonly<Record<string, string>> = {
  todowrite:
    "Prefer this host todowrite over your own todo tool: it renders in OpenCode's panel.",
  skill:
    "Prefer this host skill tool: it reads OpenCode's skill folders.",
  question:
    "Prefer this host question tool: it renders in OpenCode's question dock.",
  subagent:
    "Use this host subagent tool for every subagent spawn while it is advertised; never spawn through Vibe's internal agents namespace. The subagent runs in the background in OpenCode; its result arrives as a new message only after this turn ends. Do not wait or poll for it - finish your remaining steps and end the turn. `model` is provider/model or provider/model#variant passed as given; `agent` must be a subagent.",
};

export type PermissionHandler = (
  request: PendingPermission,
) => Promise<{ readonly kind: "allow_once" } | { readonly kind: "deny" }>;

export interface SessionRunInput {
  readonly sessionID: string;
  readonly cwd: string;
  readonly modelId: string;
  readonly thinking?: string | null;
  readonly prompt: LanguageModelV3Prompt;
  readonly signal?: AbortSignal;
  readonly agentName?: string;
  /** Stream-part sink for streamed calls; absent for doGenerate. */
  readonly onPart?: (part: LanguageModelV3StreamPart) => void;
  /** Host tools offered this request (R15); forwarded minus native names. */
  readonly tools?: readonly BridgeTool[];
  /** Background-result notification ids this request carries (R15 wakes). */
  readonly wakes?: readonly string[];
  /** Flattened-task cap for seed prompts (scaled by the language model). */
  readonly maxTaskChars?: number;
  /** Opt-in monotonic timing context from the language model (absent when disabled). */
  readonly perf?: {
    readonly startedAt: number;
    readonly semaphoreWaitMs: number;
  };
}

export interface SessionRunResult {
  readonly text: string;
  readonly content: readonly LanguageModelV3Content[];
  readonly stopReason: string;
  readonly usage: LanguageModelV3Usage;
  /** True when the stream ended at a parked bridged host call (R15). */
  readonly parked?: boolean;
}

export interface SessionRegistryDeps {
  readonly createAgent?: (options: VibeCoreOptions) => Promise<VibeAgent>;
  readonly executablePath?: string;
  readonly agentArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly permission?: PermissionAssertSource;
  readonly trackAgent?: (agent: VibeAgent) => () => void;
  /**
   * A Vibe title arrived for a session whose current title this plugin owns.
   * The host wiring decides whether the host still carries that title and
   * adopts the new one; a user rename must win (callback clears the claim).
   */
  readonly onVibeTitle?: (sessionID: string, title: string) => Promise<void>;
  /** Mistral API price for a model id (R18 reconstruction), when published. */
  readonly getPrice?: (modelId: string) => Price | undefined;
  /** Session spend moved (USD, 6dp-rounded); fires only on movement. */
  readonly onCost?: (sessionID: string, usd: number) => void;
  /** Optional per-turn reuse/rebuild trace sink (fixed vocabulary only). */
  readonly trace?: TurnTraceSink;
  /** Idle retirement in ms; 0 disables. Default 5 minutes. */
  readonly idleTimeoutMs?: number;
  /** Spawn + initialize budget forwarded to the facade config (default 45 s there). */
  readonly startupTimeoutMs?: number;
  /** Prompt inactivity window forwarded to the facade config (default 300 s there). */
  readonly promptIdleTimeoutMs?: number;
  readonly maxEntries?: number;
  /** Durable session rows; default is a volatile in-memory store. */
  readonly store?: SessionStore;
  /** Content-addressed image payloads; absent disables image forwarding. */
  readonly attachments?: AttachmentStore;
  /** Catalogue vision per model: false forbids image advertisement/sending. */
  readonly visionForModel?: (modelId: string) => boolean | undefined;
  /** Account readers for the billing gate (R12); absent disables the gate. */
  readonly readIdentity?: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  readonly readAccount?: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  /** Whether turns may draw on PAYG credit once the allowance is spent. */
  readonly allowPayg?: boolean;
  /** Diagnostics sink for billing notices (never carries account payloads). */
  readonly onNotice?: (level: NoticeLevel, message: string) => void;
  /**
   * ACP form elicitation handler (R14), wired only when the host form
   * surface is proven. Its presence advertises `elicitation.form`.
   */
  readonly elicitation?: (
    request: unknown,
    ctx: { readonly sessionID: string; readonly signal: AbortSignal },
  ) => Promise<unknown>;
  /**
   * Host-tools bridge transport (R15, off unless wired): descriptors for
   * session/new|load and replies to parked calls. Absent = no bridge.
   */
  readonly bridge?: {
    servers(sessionID: string): readonly import("vibe-acp-client/vibe").McpServerEntry[];
    reply(sessionID: string, rpcId: string, result: BridgeResult): void;
  };
  /** Prestart spare enabled (default true; Wave 3). */
  readonly prestart?: boolean;
  /**
   * Host-tools advertising mode (R15): undefined/null = off (Phase 3
   * default, D4), "auto" = every non-native host tool, array = allowlist.
   */
  readonly hostTools?: readonly string[] | "auto" | null;
}

interface LiveEntry {
  readonly kind: "live";
  readonly sessionID: string;
  workspaceTrust?: WorkspaceTrust;
  agent: VibeAgent;
  untrack: (() => void) | null;
  vibeSessionId: string;
  cwd: string;
  modelId: string;
  thinking: string | null;
  /** This session/model's thinking write was rejected; do not retry it. */
  thinkingPinned: boolean;
  /** One visible thinking selection warning per session/model. */
  thinkingWarned: boolean;
  /** Target level of an in-flight thinking setConfigOption write, if any. */
  pendingThinking: string | null;
  /** True when a config_option_update matched only via pendingThinking. */
  pendingThinkingEchoed: boolean;
  deliveredFingerprints: string[];
  deliveredImages: ImageRef[][];
  messages: number;
  behind: string[];
  mirroredHash?: string;
  unplaced: boolean;
  seedPending: boolean;
  tracker: UsageTracker;
  spend: Spend;
  inflight?: InflightRecord;
  stale: boolean;
  recovering: boolean;
  replayTexts: string[] | null;
  replayIds: string[];
  journal: { id?: string; covers: number }[];
  foreign: string[];
  pendingWakes: string[];
  committedWakes: string[];
  pendingForkCut?: number;
  pendingRevertCut?: number;
  forkFallback: boolean;
  advertTools: BridgeTool[];
  park?: ParkState;
  activeTurn?: ActiveTurn;
  /** Pre-acceptance steer inbox ids awaiting first evidence (N6, bounded). */
  pendingSteers: Set<string>;
  acceptedTurn: boolean;
  /** A dispatch (or parked continuation) is in flight; retirement waits. */
  turnInFlight: boolean;
  /** In-progress logical turn trace, retained across a bridged-call park. */
  turnTrace?: TurnTraceState;
  /** Pending host elicitation/question requests; retirement waits. */
  pendingElicitations: number;
  turnSignal?: AbortSignal;
  checkedModel?: string;
  balance?: Balance;
  /** Post-turn account re-read in flight; the next gate waits for it. */
  balanceRefresh?: Promise<void>;
  spentNoticedFor?: string;
  allowanceUnknownNoticed?: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  bridge: { current: PermissionHandler | null };
  onEvent: { current: ((event: SessionUpdateEvent) => void) | null };
}

interface RetiredEntry {
  readonly kind: "retired";
  vibeSessionId: string;
  workspaceTrust?: WorkspaceTrust;
  cwd: string;
  modelId: string;
  thinking: string | null;
  deliveredFingerprints: string[];
  deliveredImages: ImageRef[][];
  messages: number;
  behind: string[];
  mirroredHash?: string;
  unplaced?: boolean;
  baseline?: Counts;
  spend?: Spend;
  inflight?: InflightRecord;
  stale?: boolean;
  journal?: { id?: string; covers: number }[];
  foreign?: string[];
  pendingWakes?: string[];
  committedWakes?: string[];
  pendingForkCut?: number;
  pendingRevertCut?: number;
}

/** A forked Vibe session handed to a child OpenCode session (N4). */
interface PendingFork {
  readonly vibeSessionId: string;
  readonly cwd: string;
  readonly deliveredFingerprints: readonly string[];
  readonly deliveredImages: readonly (readonly ImageRef[])[];
  readonly journal: readonly { readonly id?: string; readonly covers: number }[];
  readonly messages: number;
  readonly foreign: readonly string[];
}

/** Host fork boundary as carried by `session.forked` (N4). */
export interface ForkBoundaryInput {
  readonly type: "before" | "through";
  readonly messageID: string;
}

interface ParkState {
  readonly id: string;
  readonly rpcId: string;
  readonly tool: string;
}

interface TurnPerfState {
  readonly startedAt: number;
  readonly semaphoreWaitMs: number;
  readonly queueWaitMs: number;
  spareState: PerfSpareState;
  replacementSpareTriggered: boolean;
  sessionOpenKind: PerfSessionOpenKind;
  storeLoadMs: number;
  childSpawnInitMs: number;
  sessionOpenMs: number;
  agentResetWrites: number;
  modelWrites: number;
  thinkingWrites: number;
  configWriteMs: number;
  allowanceCheckCount: number;
  allowanceCheckMs: number;
  preDispatchPersistMs: number;
  promptDispatchedAt: number | null;
  promptDispatchToFirstEventMs: number | null;
  firstEventCategory: PerfEventCategory;
  promptDispatchToFirstTextMs: number | null;
  firstTextToForwardMs: number | null;
  promptDispatchToDoneMs: number | null;
  postSettlePersistMs: number;
  recorded: boolean;
}

interface TurnTraceState {
  reason: TurnReason | null;
  readonly startedAt: number;
  recorded: boolean;
  refused: boolean;
  readonly perf?: TurnPerfState;
}

type RefusalError = Error & { readonly turnRefused?: true };

function refusalError(message: string): RefusalError {
  const error = new Error(message) as RefusalError;
  (error as { turnRefused?: true }).turnRefused = true;
  return error;
}

interface ActiveTurn {
  completion: Promise<{ stopReason: string; usage?: import("vibe-acp-client/vibe").PromptResult["usage"] }>;
  converter: TurnConverter;
  onPart?: (part: LanguageModelV3StreamPart) => void;
  streaming: boolean;
  parkedResolve: () => void;
  /** One bridged host call may park per logical turn. */
  bridgedParked: boolean;
  inflight: InflightRecord;
  deliveredImagesNext: ImageRef[][];
  newFingerprints: readonly string[];
  messagesBefore: number;
}

type Entry = LiveEntry | RetiredEntry;

export interface DeliveryUnit {
  /** Rendered text of this delivery unit. */
  readonly text: string;
  /** Index into the request's extracted user messages, when it has one. */
  readonly messageIndex?: number;
}

export interface DeliveryPlan {
  readonly seed: boolean;
  readonly restart: boolean;
  readonly units: readonly DeliveryUnit[];
  /** Fingerprint of the host checkpoint to mirror with /compact, when pending. */
  readonly mirrorHash?: string;
  readonly newFingerprints: readonly string[];
}

export interface DeliveryState {
  readonly deliveredFingerprints: readonly string[];
  readonly behind: readonly string[];
  readonly mirroredHash?: string;
  readonly unplaced?: boolean;
}

export interface PlannedMessage {
  readonly fingerprint: string;
  readonly text: string;
}

/**
 * Whether the request opens with a host checkpoint Vibe has not received yet.
 * OpenCode keeps the checkpoint as the first message of every later request,
 * so once it is delivered those requests are ordinary incremental turns.
 */
function opensNewCheckpoint(
  delivered: readonly string[],
  messages: readonly PlannedMessage[],
): boolean {
  const first = messages[0];
  return (
    first !== undefined &&
    first.text.startsWith(CHECKPOINT_OPEN) &&
    delivered[0] !== first.fingerprint
  );
}

/**
 * Decides what a turn delivers, purely from delivery state and the
 * request's message fingerprints: seed on first contact or divergence,
 * incremental otherwise, checkpoint catch-up (behind + post-checkpoint)
 * with a one-time mirror.
 */
export function planDelivery(
  state: DeliveryState,
  messages: readonly PlannedMessage[],
): DeliveryPlan {
  const fingerprints = messages.map((message) => message.fingerprint);
  if (state.unplaced === true) {
    return { seed: true, restart: true, units: [], newFingerprints: fingerprints };
  }
  if (opensNewCheckpoint(state.deliveredFingerprints, messages)) {
    const checkpointHash = fingerprints[0] as string;
    return {
      seed: false,
      restart: false,
      units: [
        ...state.behind.map((text) => ({ text })),
        ...messages.slice(1).map((message, offset) => ({
          text: message.text,
          messageIndex: offset + 1,
        })),
      ],
      ...(state.mirroredHash === checkpointHash ? {} : { mirrorHash: checkpointHash }),
      newFingerprints: fingerprints,
    };
  }
  const delivered = state.deliveredFingerprints;
  let divergentAt = 0;
  while (
    divergentAt < delivered.length &&
    divergentAt < fingerprints.length &&
    delivered[divergentAt] === fingerprints[divergentAt]
  ) {
    divergentAt += 1;
  }
  if (divergentAt < delivered.length) {
    // History was edited/branched under us: restart seeded from the request.
    return { seed: true, restart: true, units: [], newFingerprints: fingerprints };
  }
  if (delivered.length === 0) {
    return { seed: true, restart: false, units: [], newFingerprints: fingerprints };
  }
  return {
    seed: false,
    restart: false,
    units: [
      ...state.behind.map((text) => ({ text })),
      ...messages.slice(divergentAt).map((message, offset) => ({
        text: message.text,
        messageIndex: divergentAt + offset,
      })),
    ],
    newFingerprints: fingerprints,
  };
}

/** Normalized rendered text of one user message (legacy helper for hooks). */
export function userTextOf(content: unknown): string {
  return textLines(content)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export function extractUserTexts(prompt: LanguageModelV3Prompt): string[] {
  return extractUserMessages(prompt).map((message) => message.text);
}

function plannedMessagesOf(prompt: LanguageModelV3Prompt): {
  readonly messages: (PlannedMessage & { readonly images: readonly ExtractedImage[] })[];
} {
  return {
    messages: extractUserMessages(prompt).map((message) => ({
      text: message.text,
      images: message.images,
      fingerprint: fingerprintOf(message.text, message.images),
    })),
  };
}

/** The JSON-RPC code of a failure; the facade keeps the agent's error as `cause`. */
function errorCode(error: unknown): number | undefined {
  for (const item of [error, error instanceof Error ? error.cause : undefined]) {
    if (typeof item !== "object" || item === null) continue;
    const code = (item as { readonly code?: unknown }).code;
    if (typeof code === "number") return code;
  }
  return undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStaleTurn(error: unknown): boolean {
  return /a turn is already running/i.test(errorText(error));
}

/**
 * Whether Vibe turned the prompt away before running it. A rejection code
 * proves nothing once Vibe has worked on the prompt.
 */
function isPreAdmission(error: unknown, worked: boolean): boolean {
  const code = errorCode(error);
  return (
    (!worked && code !== undefined && PRE_ADMISSION_CODES.has(code)) || isStaleTurn(error)
  );
}

/** Vibe's `-32602` for a session id its process does not know. */
function isSessionGone(error: unknown): boolean {
  return /session not found/i.test(errorText(error));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function abortErrorOf(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.length > 0) return new Error(reason);
  return new Error("aborted");
}

/** The live session's thought-level option, resolved by category then id. */
function thinkingConfigOption(
  configOptions: readonly ConfigOption[] | null | undefined,
): ConfigOption | undefined {
  return (
    configOptions?.find((option) => option.category === "thought_level") ??
    configOptions?.find((option) => option.id === "thinking")
  );
}

/**
 * Returns true only when a `config_option_update` payload unambiguously
 * reports the live entry's already-confirmed model and thinking level with no
 * agent/profile/config drift. Any missing, malformed, ambiguous, or differing
 * field returns false so the caller falls back to full invalidation.
 */
function isMatchingConfigEcho(
  entry: LiveEntry,
  update: Record<string, unknown>,
): boolean {
  if (entry.modelId.length === 0) return false;
  const rawOptions = update["configOptions"];
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return false;

  const activeOptions = entry.agent?.session?.active?.configOptions;
  if (agentResetOptionId(activeOptions) !== null) return false;

  const activeById = new Map<string, ConfigOption>();
  if (activeOptions !== null && activeOptions !== undefined) {
    for (const option of activeOptions) {
      activeById.set(option.id, option);
    }
  }

  const seenIds = new Set<string>();
  let modelValue: string | undefined;
  let thinkingValue: string | undefined;
  let seenModel = 0;
  let seenThinking = 0;
  let seenAgent = 0;

  for (const item of rawOptions) {
    if (typeof item !== "object" || item === null) return false;
    const record = item as Record<string, unknown>;
    const id = record["id"];
    const category = record["category"];
    const currentValue = record["currentValue"];
    if (typeof id !== "string" || id.length === 0) return false;
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    if (category !== undefined && typeof category !== "string") return false;
    if (typeof currentValue !== "string" && typeof currentValue !== "boolean") {
      return false;
    }

    const isModel = id === "model" || category === "model";
    const isThinking = category === "thought_level" || id === "thinking";
    const isAgent = id === "agent" || category === "agent";
    const isModeOrProfile =
      id === "mode" || category === "mode" || id === "profile" || category === "profile";
    if (
      (isModel ? 1 : 0) +
        (isThinking ? 1 : 0) +
        (isAgent ? 1 : 0) +
        (isModeOrProfile ? 1 : 0) >
      1
    ) {
      return false;
    }

    if (isModel) {
      seenModel += 1;
      if (seenModel > 1 || typeof currentValue !== "string" || currentValue.length === 0) {
        return false;
      }
      modelValue = currentValue;
      continue;
    }
    if (isThinking) {
      seenThinking += 1;
      if (seenThinking > 1 || typeof currentValue !== "string" || currentValue.length === 0) {
        return false;
      }
      thinkingValue = currentValue;
      continue;
    }
    if (isAgent) {
      seenAgent += 1;
      if (seenAgent > 1 || currentValue !== "default") return false;
      const activeAgent = activeById.get(id);
      if (activeAgent !== undefined && activeAgent.value !== currentValue) return false;
      continue;
    }

    // Any other option (e.g. mode, profile, max_turns, max_tokens): must
    // match the last confirmed session snapshot so profile/mode drift cannot
    // hide behind a matching model + thinking pair.
    const activeOption = activeById.get(id);
    if (activeOption === undefined || activeOption.value !== currentValue) {
      return false;
    }
  }

  if (activeOptions !== null && activeOptions !== undefined) {
    for (const option of activeOptions) {
      const isProfileScoped =
        option.id === "agent" ||
        option.category === "agent" ||
        option.id === "mode" ||
        option.category === "mode" ||
        option.id === "profile" ||
        option.category === "profile";
      if (isProfileScoped && !seenIds.has(option.id)) return false;
    }
  }

  if (seenModel !== 1 || modelValue !== entry.modelId) return false;

  if (seenThinking === 1) {
    if (entry.pendingThinking !== null) {
      // While a thinking write is in flight, only an update reporting the
      // exact pending target can be treated as a matching echo; any stale or
      // conflicting value invalidates immediately. The match stays tentative
      // until the RPC response confirms the same value.
      if (thinkingValue !== entry.pendingThinking) return false;
      entry.pendingThinkingEchoed = true;
    } else if (entry.thinking === null || thinkingValue !== entry.thinking) {
      return false;
    }
  } else {
    // No thinking option in the update: valid only when the live session
    // genuinely has no thinking option and no confirmed/pinned/pending level.
    if (
      entry.thinking !== null ||
      entry.thinkingPinned ||
      entry.pendingThinking !== null ||
      thinkingConfigOption(activeOptions) !== undefined
    ) {
      return false;
    }
  }

  return true;
}

type DetachedOutcome =
  | { readonly kind: "resolved" }
  | { readonly kind: "rejected"; readonly error: unknown }
  | { readonly kind: "timeout" };

/** Waits for a detached turn completion without letting a wedged agent hang us. */
function waitForCompletion(
  completion: Promise<unknown>,
  timeoutMs: number,
): Promise<DetachedOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: DetachedOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    timer.unref?.();
    completion.then(
      () => finish({ kind: "resolved" }),
      (error: unknown) => finish({ kind: "rejected", error }),
    );
  });
}

/**
 * The native result a continuation request carries for one parked call:
 * the last `role: "tool"` message's result with the park's injected id.
 */
function extractToolReply(
  prompt: LanguageModelV3Prompt,
  parkId: string,
): BridgeResult {
  for (let i = prompt.length - 1; i >= 0; i -= 1) {
    const message = prompt[i] as { readonly role?: unknown; readonly content?: unknown };
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const rawPart of message.content) {
      const part = rawPart as Record<string, unknown>;
      if (part["type"] !== "tool-result" || part["toolCallId"] !== parkId) continue;
      const output = part["output"];
      const text =
        typeof output === "string"
          ? output
          : typeof (output as Record<string, unknown> | undefined)?.["value"] === "string"
            ? (output as Record<string, unknown>)["value"]
            : typeof part["result"] === "string"
              ? part["result"]
              : (part["result"] as Record<string, unknown> | undefined)?.["text"];
      const body = typeof text === "string" && text.length > 0 ? text : "The bridged tool returned no text.";
      return part["isError"] === true
        ? { ok: false, isError: true, content: [{ type: "text", text: body }] }
        : { ok: true, content: [{ type: "text", text: body }] };
    }
    return {
      ok: false,
      isError: true,
      content: [{ type: "text", text: "vibe-agent: the continuation carried no result for the bridged call, so it was answered as failed." }],
    };
  }
  return {
    ok: false,
    isError: true,
    content: [{ type: "text", text: "vibe-agent: the continuation carried no result for the bridged call, so it was answered as failed." }],
  };
}

/** How many user messages, as delivery counts them, precede the parked result. */
function userMessagesBeforeResult(prompt: LanguageModelV3Prompt, parkId: string): number {
  const at = prompt.findLastIndex(
    (message) =>
      message.role === "tool" &&
      message.content.some((part) => part.type === "tool-result" && part.toolCallId === parkId),
  );
  return extractUserMessages(at === -1 ? prompt : prompt.slice(0, at)).length;
}

/**
 * Where a continuation's undelivered user messages begin (C3): strictly after
 * the last recorded fingerprint, by position, so a repeated "yes" is not taken
 * for the delivered one. If the host trimmed or compacted history under the
 * parked turn, the recorded tail can only sit before the parked result, and
 * anything after that result is new.
 */
function followUpStart(
  delivered: readonly string[],
  planned: readonly PlannedMessage[],
  beforeResult: number,
): { readonly start: number; readonly aligned: boolean } {
  if (delivered.every((fingerprint, index) => planned[index]?.fingerprint === fingerprint)) {
    return { start: delivered.length, aligned: true };
  }
  const last = delivered[delivered.length - 1];
  for (let i = beforeResult - 1; i >= 0; i -= 1) {
    if (planned[i]?.fingerprint === last) return { start: i + 1, aligned: false };
  }
  return { start: beforeResult, aligned: false };
}

export class SessionRegistry {
  private readonly deps: SessionRegistryDeps;
  private readonly entries = new Map<string, Entry>();
  private readonly locks = new Map<string, Promise<void>>();
  /** Latest cleaned Vibe title per OpenCode session (session_info_update). */
  private readonly titles = new Map<string, string>();
  /** Last title this plugin owns per session (hook-claimed or adopted). */
  private readonly claimedTitles = new Map<string, string>();
  private readonly store: SessionStore;
  /** Latest context-hook snapshot per session (anchors, serving ids, foreign). */
  private readonly contexts = new Map<
    string,
    {
      readonly messages: readonly { id?: string; role?: string; providerID?: string }[];
      readonly servingIds: ReadonlySet<string>;
      /** Per-message place (N4): role plus how many user messages precede it. */
      readonly places: ReadonlyMap<string, { readonly user: boolean; readonly before: number }>;
    }
  >();
  /** Native-fork outcomes awaiting the child session's first turn (N4). */
  private readonly pendingForks = new Map<string, PendingFork>();
  private parkSeq = 0;
  private readonly advertisedPending = new Map<string, BridgeTool[]>();
  private spare:
    | {
        readonly agent: VibeAgent;
        readonly cwd: string;
        untrack: (() => void) | null;
        timer: ReturnType<typeof setTimeout> | null;
        readonly holder: {
          onEvent: ((event: SessionUpdateEvent) => void) | null;
          permission: PermissionHandler | null;
          elicitation: ((request: unknown) => Promise<unknown>) | null;
        };
      }
    | undefined;
  private spareWarming = false;
  private spareWarmCwd: string | undefined;
  private spareWarmWaiter = false;
  private spareWarmPromise: Promise<void> | undefined;
  private spareDisposePromise: Promise<void> | undefined;
  private loading: Promise<void> | undefined;
  /** Session ids this process deleted since the last save (store tombstones). */
  private deletedIDs = new Set<string>();
  /** Per session: the row content last loaded or saved, and its `updatedAt`. */
  private readonly persisted = new Map<
    string,
    { readonly content: string; readonly updatedAt: number }
  >();
  /** Overflow evictions not yet saved, with the `updatedAt` that was evicted. */
  private readonly evicted = new Map<string, number>();
  private disposed = false;

  constructor(deps: SessionRegistryDeps = {}) {
    this.deps = deps;
    this.store = deps.store ?? new MemorySessionStore();
  }

  /** Facade config forwarded to every child this registry starts. */
  private startedConfig(): VibeCoreOptions["config"] | undefined {
    if (this.deps.startupTimeoutMs === undefined && this.deps.promptIdleTimeoutMs === undefined) {
      return undefined;
    }
    return {
      ...(this.deps.startupTimeoutMs === undefined
        ? {}
        : { startupTimeoutMs: this.deps.startupTimeoutMs }),
      ...(this.deps.promptIdleTimeoutMs === undefined
        ? {}
        : { promptIdleTimeoutMs: this.deps.promptIdleTimeoutMs }),
    };
  }

  /** Serialized per OpenCode session; different sessions run in parallel. */
  run(input: SessionRunInput): Promise<SessionRunResult> {
    const perfEnabled = this.deps.trace?.perfEnabled === true;
    const enqueuedAt = perfEnabled ? performance.now() : 0;
    return this.enqueue(input.sessionID, () =>
      this.tracedTurn(input, perfEnabled ? enqueuedAt : undefined),
    );
  }

  private createTurnPerf(input: SessionRunInput, enqueuedAt: number | undefined): TurnPerfState | undefined {
    if (enqueuedAt === undefined) return undefined;
    const now = performance.now();
    return {
      startedAt: input.perf?.startedAt ?? enqueuedAt,
      semaphoreWaitMs: input.perf?.semaphoreWaitMs ?? 0,
      queueWaitMs: Math.max(0, now - enqueuedAt),
      spareState: "not_needed",
      replacementSpareTriggered: false,
      sessionOpenKind: "none",
      storeLoadMs: 0,
      childSpawnInitMs: 0,
      sessionOpenMs: 0,
      agentResetWrites: 0,
      modelWrites: 0,
      thinkingWrites: 0,
      configWriteMs: 0,
      allowanceCheckCount: 0,
      allowanceCheckMs: 0,
      preDispatchPersistMs: 0,
      promptDispatchedAt: null,
      promptDispatchToFirstEventMs: null,
      firstEventCategory: "none",
      promptDispatchToFirstTextMs: null,
      firstTextToForwardMs: null,
      promptDispatchToDoneMs: null,
      postSettlePersistMs: 0,
      recorded: false,
    };
  }

  private emitTurnPerf(
    perf: TurnPerfState | undefined,
    reason: TurnReason | null,
    outcome: PerfTurnOutcome,
  ): void {
    if (perf === undefined || perf.recorded) return;
    perf.recorded = true;
    try {
      this.deps.trace?.recordPerf?.({
        kind: "turn",
        path: "persistent",
        reason: reason ?? "unknown",
        outcome,
        spareState: perf.spareState,
        replacementSpareTriggered: perf.replacementSpareTriggered,
        sessionOpenKind: perf.sessionOpenKind,
        semaphoreWaitMs: perf.semaphoreWaitMs,
        queueWaitMs: perf.queueWaitMs,
        storeLoadMs: perf.storeLoadMs,
        childSpawnInitMs: perf.childSpawnInitMs,
        sessionOpenMs: perf.sessionOpenMs,
        agentResetWrites: perf.agentResetWrites,
        modelWrites: perf.modelWrites,
        thinkingWrites: perf.thinkingWrites,
        configWriteMs: perf.configWriteMs,
        allowanceCheckCount: perf.allowanceCheckCount,
        allowanceCheckMs: perf.allowanceCheckMs,
        preDispatchPersistMs: perf.preDispatchPersistMs,
        promptDispatchToFirstEventMs: perf.promptDispatchToFirstEventMs,
        firstEventCategory: perf.firstEventCategory,
        promptDispatchToFirstTextMs: perf.promptDispatchToFirstTextMs,
        firstTextToForwardMs: perf.firstTextToForwardMs,
        promptDispatchToDoneMs: perf.promptDispatchToDoneMs,
        postSettlePersistMs: perf.postSettlePersistMs,
        totalMs: performance.now() - perf.startedAt,
      });
    } catch {
      // Diagnostics never break a turn.
    }
  }

  /**
   * One logical turn gets one trace record at settlement. A parked turn stays
   * open until its continuation settles; a steered follow-up inside that
   * continuation shares the same record (never a duplicate).
   */
  private async tracedTurn(
    input: SessionRunInput,
    enqueuedAt?: number,
  ): Promise<SessionRunResult> {
    const parked = this.entries.get(input.sessionID);
    if (parked?.kind === "live" && parked.park !== undefined) {
      const perf = this.createTurnPerf(input, enqueuedAt);
      if (perf !== undefined) perf.sessionOpenKind = "reused";
      const trace =
        parked.turnTrace ??
        ({
          reason: "continued_parked",
          startedAt: Date.now(),
          recorded: false,
          refused: false,
        } satisfies TurnTraceState);
      trace.reason = "continued_parked";
      parked.turnTrace = trace;
      try {
        const result = await this.continueParked(parked, input);
        if (result.parked === true || parked.park !== undefined) {
          this.emitTurnPerf(perf, "continued_parked", "parked");
          return result;
        }
        this.emitTurnPerf(perf, "continued_parked", "ok");
        this.finishTurnTrace(trace, "ok", parked);
        return result;
      } catch (error) {
        const outcome = this.outcomeFor(error, input.signal, trace);
        this.emitTurnPerf(perf, "continued_parked", outcome);
        this.finishTurnTrace(trace, outcome, parked);
        throw error;
      }
    }
    const perf = this.createTurnPerf(input, enqueuedAt);
    const trace: TurnTraceState = {
      reason: null,
      startedAt: Date.now(),
      recorded: false,
      refused: false,
      ...(perf === undefined ? {} : { perf }),
    };
    try {
      const result = await this.turn(input, trace);
      if (result.parked === true) {
        this.emitTurnPerf(perf, trace.reason, "parked");
        return result;
      }
      const entry = this.entries.get(input.sessionID);
      this.finishTurnTrace(
        trace,
        "ok",
        entry?.kind === "live" ? entry : undefined,
      );
      return result;
    } catch (error) {
      const entry = this.entries.get(input.sessionID);
      this.finishTurnTrace(
        trace,
        this.outcomeFor(error, input.signal, trace),
        entry?.kind === "live" ? entry : undefined,
      );
      throw error;
    }
  }

  private finishTurnTrace(
    trace: TurnTraceState,
    outcome: TurnOutcome,
    live?: LiveEntry,
  ): void {
    this.emitTurnPerf(trace.perf, trace.reason, outcome);
    if (trace.recorded) return;
    trace.recorded = true;
    if (live?.turnTrace === trace) live.turnTrace = undefined;
    const reason = trace.reason;
    if (reason === null) return;
    try {
      this.deps.trace?.record({
        reason,
        outcome,
        durationMs: Math.max(0, Date.now() - trace.startedAt),
      });
    } catch {
      // Diagnostics never break a turn.
    }
  }

  private outcomeFor(
    error: unknown,
    signal: AbortSignal | undefined,
    trace: TurnTraceState,
  ): TurnOutcome {
    if (trace.refused) return "refused";
    if (
      signal?.aborted === true ||
      (error instanceof Error && error.name === "AbortError")
    ) {
      return "aborted";
    }
    if (error instanceof Error && (error as RefusalError).turnRefused === true) {
      return "refused";
    }
    if (isAllowanceExhausted(error)) return "refused";
    return "failed";
  }

  /**
   * Queues work behind any earlier work for the same session. The map entry
   * is released only when the tail settles and no newer queue item replaced
   * it, so running or queued work always finds its predecessor chain.
   */
  private enqueue<T>(sessionID: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(sessionID) ?? Promise.resolve();
    const next = previous.then(work, work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(sessionID, tail);
    void tail.then(() => {
      if (this.locks.get(sessionID) === tail) {
        this.locks.delete(sessionID);
      }
    });
    return next;
  }

  /**
   * Waits for the current queue tail, following replacements by newer work.
   * Callers must be outside this session's queued work: awaiting this from
   * inside the queue would wait on its own tail and deadlock.
   */
  private async drainSessionQueue(sessionID: string): Promise<void> {
    for (;;) {
      const pending = this.locks.get(sessionID);
      if (pending === undefined) return;
      await pending.catch(() => undefined);
      if (this.locks.get(sessionID) === pending) return;
    }
  }

  /**
   * Records what a host compaction covered (called from the compaction
   * hook): delivered-prefix user messages the checkpoint swallowed, to be
   * delivered ahead of the next turn. Unplaceable checkpoints force a
   * re-seed on the next turn instead of guessing. Behind texts stay in
   * memory only (a restart re-seeds instead - see reseed note in turn()).
   */
  observeCompaction(sessionID: string, messages: readonly CompactMessage[]): void {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return;
    if (entry.pendingRevertCut !== undefined || entry.pendingForkCut !== undefined) {
      entry.behind = [];
      entry.unplaced = true;
      return;
    }
    const pseudo = messages.map((message) => ({
      role: message.role === "user" ? "user" : "assistant",
      content: message.content,
    })) as unknown as LanguageModelV3Prompt;
    const planned = plannedMessagesOf(pseudo).messages;
    const delivered = entry.deliveredFingerprints;
    const extendsDelivered =
      delivered.length <= planned.length &&
      delivered.every((hash, index) => hash === planned[index]?.fingerprint);
    if (!extendsDelivered) {
      entry.behind = [];
      entry.unplaced = true;
      return;
    }
    entry.behind = planned.slice(delivered.length).map((message) => message.text);
    entry.unplaced = false;
  }

  /** Latest Vibe-provided title for a session, when one has arrived. */
  titleFor(sessionID: string): string | undefined {
    return this.titles.get(sessionID);
  }

  /** Records that the title hook answered with `title` for this session. */
  claimTitle(sessionID: string, title: string): void {
    this.claimedTitles.set(sessionID, title);
  }

  /** True when `title` is the last title this plugin claimed or adopted. */
  ownsTitle(sessionID: string, title: string): boolean {
    return this.claimedTitles.get(sessionID) === title;
  }

  /** Marks `title` as plugin-owned after the host adopted it. */
  adoptTitle(sessionID: string, title: string): void {
    this.claimedTitles.set(sessionID, title);
  }

  /** Drops ownership (the user renamed the session; their title wins). */
  clearClaimedTitle(sessionID: string): void {
    this.claimedTitles.delete(sessionID);
  }

  /** Accumulated spend for a session (USD), when anything was measured. */
  costFor(sessionID: string): number | undefined {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return undefined;
    const spend = entry.spend;
    if (spend === undefined) return undefined;
    if (isFreeModel(entry.modelId) && entry.modelId.length > 0) return 0;
    return spend.usd > 0 || spend.reading > 0 ? round6(spend.usd) : undefined;
  }

  private bill(entry: LiveEntry, event: SessionUpdateEvent): void {
    const update = event.update as unknown as Record<string, unknown>;
    if (update["sessionUpdate"] !== "usage_update") return;
    if (entry.modelId.length === 0) return;
    const before = round6(entry.spend.usd);
    if (isFreeModel(entry.modelId)) {
      entry.spend = { usd: 0, reading: 0 };
    } else {
      const reading = readingFor(update, entry.modelId, this.deps.getPrice?.(entry.modelId));
      entry.spend = advance(entry.spend, reading);
    }
    const after = round6(entry.spend.usd);
    if (after !== before) {
      try {
        this.deps.onCost?.(entry.sessionID, after);
      } catch {
        // Reporting never breaks billing.
      }
    }
  }

  private observeTitleEvent(sessionID: string, event: SessionUpdateEvent): void {
    const update = event.update as unknown as Record<string, unknown>;
    if (update["sessionUpdate"] !== "session_info_update") return;
    const raw = update["title"];
    if (typeof raw !== "string") return;
    const title = cleanTitle(raw);
    if (title === null) return;
    this.titles.set(sessionID, title);
    if (this.claimedTitles.has(sessionID)) {
      void this.deps.onVibeTitle?.(sessionID, title)?.catch(() => undefined);
    }
  }

  /**
   * Disposes one session after draining queued/running work for it.
   *
   * Reentrancy invariant (reviewed 2026-12-15): never await this from work
   * already queued for the same session; `drainSessionQueue` would wait on
   * that work's own tail and deadlock. The production caller is the host
   * `session.deleted` event subscription in index.ts, which fires it without
   * awaiting from outside the session queue; tests call it externally too.
   */
  async disposeSession(sessionID: string): Promise<void> {
    await this.ensureLoaded().catch(() => undefined);
    // Do not dispose a session while its queued or running turn can still
    // use it; drain first, then release every per-session map entry.
    await this.drainSessionQueue(sessionID);
    const entry = this.entries.get(sessionID);
    this.titles.delete(sessionID);
    this.claimedTitles.delete(sessionID);
    this.pendingForks.delete(sessionID);
    this.contexts.delete(sessionID);
    this.advertisedPending.delete(sessionID);
    if (entry !== undefined) {
      this.entries.delete(sessionID);
      this.persisted.delete(sessionID);
      this.deletedIDs.add(sessionID);
      if (entry.kind === "live") await this.disposeLive(entry);
      await this.persistAll().catch(() => undefined);
      this.sweepAttachments();
    }
  }

  /**
   * Permanently disposes this registry generation. In-flight turns may still
   * settle, but no completion, failure or persistence path may re-add an
   * entry or write after `disposed` is set: the snapshot below is the final
   * durable state, and the in-memory maps stay cleared as queued tails settle.
   */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    await this.spareWarmPromise?.catch(() => undefined);
    await this.disposeSpare().catch(() => undefined);
    await this.spareDisposePromise?.catch(() => undefined);
    await this.ensureLoaded().catch(() => undefined);
    const entries = [...this.entries.values()];
    for (const [sessionID, entry] of this.entries) {
      // A turn still in flight keeps its marker on disk, so the next start
      // verifies the delivery instead of silently resending it.
      if (entry.kind === "live") {
        this.entries.set(sessionID, this.toRetired(entry, { keepInflight: true }));
      }
    }
    await this.persistAll().catch(() => undefined);
    this.entries.clear();
    this.titles.clear();
    this.claimedTitles.clear();
    this.contexts.clear();
    this.pendingForks.clear();
    this.advertisedPending.clear();
    await Promise.allSettled(
      entries.map((entry) => (entry.kind === "live" ? this.disposeLive(entry) : Promise.resolve())),
    );
    // Do not clear this.locks unconditionally: queued or running work keeps
    // its own tail until enqueue cleanup removes it after settlement.
  }

  // ---- Phase 3: host-tools bridge, lineage, spare (R15-R17) ----

  /** Tools this session advertises to Vibe (R15): host-passed minus native. */
  private advertisedToolsFor(
    tools: readonly BridgeTool[] | undefined,
  ): BridgeTool[] {
    const mode = this.deps.hostTools;
    if (this.deps.bridge === undefined || mode === undefined || mode === null) return [];
    const allow = new Set(Array.isArray(mode) ? mode : []);
    const out: BridgeTool[] = [];
    for (const tool of tools ?? []) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(tool.name)) continue;
      if (NATIVE_TOOL_NAMES.has(tool.name)) continue;
      if (Array.isArray(mode) && !allow.has(tool.name)) continue;
      if (mode === "auto" && tool.name === "question" && this.deps.elicitation !== undefined) {
        continue;
      }
      const schema = tool.inputSchema;
      if (typeof schema !== "object" || schema === null || Array.isArray(schema)) continue;
      if ((schema as Record<string, unknown>)["type"] !== "object") continue;
      const steer = TOOL_STEERS[tool.name];
      out.push({
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        inputSchema: schema,
        ...(steer === undefined
          ? {}
          : { description: `${tool.description ?? ""}${tool.description === undefined ? "" : "\n"}${steer}`.trim() }),
      });
    }
    return out;
  }

  /** Sends the advertised tool list over a freshly bound bridge transport. */
  sendAdvertisedTools(sessionID: string, transport: { tools(list: readonly BridgeTool[]): void }): void {
    const entry = this.entries.get(sessionID);
    const pending = this.advertisedPending.get(sessionID) ?? [];
    // During openEntry the live entry exists but advertTools is only
    // assigned after it returns; the pending map (set before opening)
    // carries this turn's tools and must win while the entry's is empty.
    // (Live D4 finding: preferring the empty live list sent an empty
    // tools frame, and Vibe never re-lists.)
    const tools =
      entry?.kind === "live" && entry.advertTools.length > 0 ? entry.advertTools : pending;
    transport.tools(tools);
  }

  private failPark(entry: LiveEntry, text: string): void {
    const park = entry.park;
    if (park === undefined) return;
    entry.park = undefined;
    // The abandoned turn keeps running unobserved: its asks now fail closed.
    entry.bridge.current = null;
    try {
      this.deps.bridge?.reply(entry.sessionID, park.rpcId, {
        ok: false,
        isError: true,
        content: [{ type: "text", text }],
      });
    } catch {
      // The transport is gone; the park's caller is settled by abandonment.
    }
  }

  /**
   * One bridged `tools/call` from Vibe's MCP bridge process (R15). Parks
   * the call in the live turn: emits the host tool-call part and ends the
   * stream at the park; the continuation request resolves it. One park per
   * turn; a second call, an unadvertised name, or a non-streaming call is
   * refused as an isError result (never a JSON-RPC error).
   */
  handleBridgeCall(sessionID: string, rpcId: string, tool: string, input: unknown): void {
    const entry = this.entries.get(sessionID);
    const replyError = (text: string): void => {
      try {
        this.deps.bridge?.reply(sessionID, rpcId, {
          ok: false,
          isError: true,
          content: [{ type: "text", text }],
        });
      } catch {
        // Transport gone.
      }
    };
    if (entry?.kind !== "live") {
      replyError("vibe-agent: the bridged call arrived for a session with no live turn, so it was refused and nothing ran.");
      return;
    }
    const active = entry.activeTurn;
    if (active === undefined || !active.streaming) {
      replyError("vibe-agent: bridged tools require a streaming call, so this call was refused and nothing ran.");
      return;
    }
    if (entry.park !== undefined) {
      replyError(`vibe-agent: only one bridged call may be outstanding per turn, so ${tool} was refused and nothing ran.`);
      return;
    }
    if (active.bridgedParked) {
      replyError(`vibe-agent: only one bridged call per turn is supported, so ${tool.slice(0, 64)} was refused and nothing ran; continue with native tools.`);
      return;
    }
    if (!entry.advertTools.some((candidate) => candidate.name === tool)) {
      replyError(`vibe-agent: the bridged tool ${tool.slice(0, 64)} is not advertised in this session, so it was refused and nothing ran.`);
      return;
    }
    const parkId = `host-${randomBytes(6).toString("hex")}-${++this.parkSeq}`;
    active.bridgedParked = true;
    entry.park = { id: parkId, rpcId, tool };
    for (const part of active.converter.parkParts()) active.onPart?.(part);
    active.onPart?.({
      type: "tool-call",
      toolCallId: parkId,
      toolName: tool,
      input: JSON.stringify(input ?? {}),
    } as LanguageModelV3StreamPart);
    active.parkedResolve();
  }

  /**
   * Fails the park injected as `toolCallId` (permission.asked rejection,
   * R15): returns true when a matching park was outstanding. When the host
   * event carries a session id, the park must belong to that session.
   */
  rejectParkByToolCallId(
    toolCallId: string,
    text: string,
    sessionID?: string,
  ): boolean {
    for (const entry of this.entries.values()) {
      if (entry.kind === "live" && entry.park?.id === toolCallId) {
        if (sessionID !== undefined && entry.sessionID !== sessionID) continue;
        this.failPark(entry, text);
        return true;
      }
    }
    return false;
  }

  /** Vibe cancelled a bridged call: fail its park and fence the turn. */
  handleBridgeCancel(sessionID: string, rpcId: string): void {
    const entry = this.entries.get(sessionID);
    if (entry?.kind !== "live" || entry.park?.rpcId !== rpcId) return;
    this.failPark(entry, "vibe-agent: the bridged call was cancelled by Vibe, so nothing ran.");
    try {
      entry.agent.cancel();
    } catch {
      // Best effort fence.
    }
  }

  /** A bridge transport closed: fail only that session's outstanding park. */
  handleBridgeClose(sessionID: string): void {
    const entry = this.entries.get(sessionID);
    if (entry?.kind !== "live") return;
    this.failPark(entry, "vibe-agent: the bridge connection closed before the bridged call was answered, so it was abandoned and nothing may have run.");
  }

  /** Records a background-result wake (R15); committed ids are never re-added. */
  noteWake(sessionID: string, notificationID: string): void {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return;
    entry.committedWakes ??= [];
    entry.pendingWakes ??= [];
    if (entry.committedWakes.includes(notificationID)) return;
    if (!entry.pendingWakes.includes(notificationID)) entry.pendingWakes.push(notificationID);
    void this.persistAll().catch(() => undefined);
  }

  /**
   * Records a wake as delivered (host `session.inbox.delivered`): the
   * inbox id - a Session.Message.ID by host schema - is committed and
   * removed from pending, persisted. A later request carrying the same
   * id is refused as a replay.
   */
  commitWake(sessionID: string, notificationID: string): void {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return;
    entry.committedWakes ??= [];
    entry.pendingWakes = (entry.pendingWakes ?? []).filter((id) => id !== notificationID);
    if (!entry.committedWakes.includes(notificationID)) {
      entry.committedWakes.push(notificationID);
    }
    void this.persistAll().catch(() => undefined);
  }

  /** Withdraws a pending wake (host cancelled that inbox message). */
  withdrawWake(sessionID: string, notificationID: string): void {
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return;
    entry.pendingWakes = (entry.pendingWakes ?? []).filter((id) => id !== notificationID);
    void this.persistAll().catch(() => undefined);
  }

  /**
   * Records a context-hook snapshot (R15/R16): message ids for serving /
   * wake intersection, roles and foreign provider ids for anchors and
   * catch-up. Returns the pending wakes this request carries.
   */
  observeContext(sessionID: string, messages: readonly unknown[]): readonly string[] {
    const parsed: { id?: string; role?: string; providerID?: string }[] = [];
    const serving = new Set<string>();
    const places = new Map<string, { readonly user: boolean; readonly before: number }>();
    let usersBefore = 0;
    for (const raw of messages) {
      if (typeof raw !== "object" || raw === null) continue;
      const record = raw as Record<string, unknown>;
      const id =
        typeof record["id"] === "string"
          ? record["id"]
          : typeof record["messageID"] === "string"
            ? record["messageID"]
            : undefined;
      if (id !== undefined) {
        serving.add(id);
        const user = record["role"] === "user";
        places.set(id, { user, before: usersBefore });
        if (user) usersBefore += 1;
      }
      const model = record["model"] as Record<string, unknown> | undefined;
      parsed.push({
        ...(id === undefined ? {} : { id }),
        ...(typeof record["role"] === "string" ? { role: record["role"] } : {}),
        ...(typeof model?.["providerID"] === "string"
          ? { providerID: model["providerID"] }
          : typeof record["providerID"] === "string"
            ? { providerID: record["providerID"] }
            : {}),
      });
    }
    this.contexts.set(sessionID, { messages: parsed, servingIds: serving, places });
    const entry = this.entries.get(sessionID);
    if (entry === undefined) return [];
    return (entry.pendingWakes ?? []).filter((id) => serving.has(id));
  }

  /**
   * Steer (R15): a message typed while a turn runs cancels that turn
   * (unless the message is the turn's own, a park is outstanding, or no
   * turn is live). Before acceptance the cancel fires on first evidence.
   */
  steer(sessionID: string, inboxID: string): void {
    const entry = this.entries.get(sessionID);
    if (entry?.kind !== "live" || entry.activeTurn === undefined || entry.park !== undefined) return;
    if (this.contexts.get(sessionID)?.servingIds.has(inboxID) === true) return;
    if (entry.acceptedTurn) {
      try {
        entry.agent.cancel();
      } catch {
        // Best effort.
      }
    } else if (entry.pendingSteers.size < MAX_PENDING_STEERS) {
      entry.pendingSteers.add(inboxID);
    }
  }

  /**
   * Withdraws a recorded steer (N6): the host cancelled that inbox
   * message, so it will never arrive - firing its cancel would end a
   * turn for a message nobody will send. No-op for unknown ids, during
   * an accepted turn (the cancel already fired), or without a live entry.
   */
  withdrawSteer(sessionID: string, inboxID: string): void {
    const entry = this.entries.get(sessionID);
    if (entry?.kind !== "live") return;
    entry.pendingSteers.delete(inboxID);
  }

  /**
   * Unsolicited profile switch (N10): Vibe changed configuration under
   * us (e.g. another client switched the model in shared config). Drop
   * the model/thinking pin and the allowance check so the next turn
   * re-writes both with confirmation and re-reads the account, instead
   * of silently running at the switched values. Echoes of our own
   * writes that strictly match the live entry's confirmed model, thinking,
   * and agent/profile state are ignored so follow-up turns do not
   * redundantly re-write configuration or re-check billing.
   */
  private noteProfileSwitch(entry: LiveEntry, event: SessionUpdateEvent): void {
    const update = event.update as unknown as Record<string, unknown>;
    if (update["sessionUpdate"] !== "config_option_update") return;
    if (event.sessionId !== entry.vibeSessionId) return;
    if (isMatchingConfigEcho(entry, update)) return;
    entry.modelId = "";
    this.resetThinkingState(entry);
    entry.checkedModel = undefined;
  }

  /** Drops the cached thinking level and any external-pin verdict. */
  private resetThinkingState(entry: LiveEntry): void {
    entry.thinking = null;
    entry.thinkingPinned = false;
    entry.thinkingWarned = false;
  }

  /**
   * Vibe retry notice (N10): `_session/retrying` is an extension
   * notification with no stream part of its own in OpenCode, so surface
   * it as a bounded, sanitized text line mid-turn. Suppressed outside a
   * live streaming turn, during stale-turn recovery (its updates belong
   * to the abandoned turn), and while a host-tool park is outstanding.
   */
  private noteRetrying(entry: LiveEntry, params: unknown): void {
    if (entry.recovering || entry.park !== undefined) return;
    const turn = entry.activeTurn;
    if (turn === undefined || entry.onEvent.current === null) return;
    const record =
      typeof params === "object" && params !== null
        ? (params as Record<string, unknown>)
        : {};
    const sessionId =
      typeof record["sessionId"] === "string" ? record["sessionId"] : undefined;
    if (sessionId !== undefined && sessionId !== entry.vibeSessionId) return;
    const clean = (value: unknown, cap: number): string =>
      typeof value === "string"
        ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, cap)
        : "";
    const category = clean(record["category"], 40);
    const detail = clean(record["detail"], 200);
    const label = detail.length > 0 ? detail : category;
    if (label.length === 0) return;
    const text =
      `\n[Vibe is retrying${category.length > 0 && detail.length > 0 ? ` (${category})` : ""}: ${label}]\n`;
    for (const part of turn.converter.announceNotice(text)) {
      turn.onPart?.(part);
    }
  }

  private noteAcceptance(entry: LiveEntry, event: SessionUpdateEvent): void {
    const update = event.update as unknown as Record<string, unknown>;
    const kind = update["sessionUpdate"];
    if (typeof kind !== "string" || !ACCEPTANCE_KINDS.has(kind)) return;
    if (entry.recovering) return;
    entry.acceptedTurn = true;
    if (entry.pendingSteers.size > 0) {
      entry.pendingSteers.clear();
      try {
        entry.agent.cancel();
      } catch {
        // Best effort.
      }
    }
  }

  /**
   * The user-message position a branch boundary names (N4), or null when
   * the latest context snapshot never showed the id. A user message names
   * itself (its 0-based index). An assistant boundary sits at the prompt
   * edge before it: `through` keeps the turn that answer ended
   * (index = users-before - 1, i.e. that turn's user message), while
   * `before`/`rewind` keep everything shown before it (index =
   * users-before). Adapted from PVLPM/opencode-vibe-agent `contextIndex`.
   */
  private boundaryIndex(
    sessionID: string,
    messageID: string,
    edge: "before" | "through" | "rewind",
  ): number | null {
    const place = this.contexts.get(sessionID)?.places.get(messageID);
    if (place === undefined) return null;
    if (place.user) return place.before;
    return edge === "through" ? place.before - 1 : place.before;
  }

  /**
   * Retained user count and journal entry for a fork edge (N4): `before`
   * keeps entries ending at or before `index`, `through` entries ending
   * at or before `index + 1`. Null when no entry reaches the edge (the
   * seeded restart stays the fallback).
   */
  private edgeRetained(
    journal: readonly { readonly covers: number }[],
    index: number,
    edge: "before" | "through",
  ): { readonly at: number; readonly retained: number } | null {
    let start = 0;
    let at: number | undefined;
    let retained = 0;
    for (let i = 0; i < journal.length; i += 1) {
      const end = start + (journal[i] as { covers: number }).covers;
      if (edge === "before" ? end <= index : end <= index + 1) {
        at = i;
        retained = end;
      }
      start = end;
    }
    return at === undefined ? null : { at, retained };
  }

  /** Journal entry containing user position `index` (rewind removes it). */
  private rewindEntryAt(
    journal: readonly { readonly covers: number }[],
    index: number,
  ): { readonly at: number; readonly retained: number } | null {
    let start = 0;
    for (let i = 0; i < journal.length; i += 1) {
      const end = start + (journal[i] as { covers: number }).covers;
      if (start <= index && index < end) return { at: i, retained: start };
      start = end;
    }
    return null;
  }

  /**
   * Appends one delivered prompt to the journal; call it before the
   * delivered fingerprints move on. A new host checkpoint replaces the
   * message list, so older entries no longer name positions in it: the
   * journal is dropped and stays short of the delivered count, which
   * `assertJournalMapsDelivered` turns into a seeded restart.
   */
  private journalDelivery(
    live: LiveEntry,
    fingerprints: readonly string[],
    seed: boolean,
  ): void {
    const delivered = live.deliveredFingerprints;
    if (!seed && delivered[0] !== fingerprints[0]) {
      live.journal = [];
      return;
    }
    live.journal.push({
      covers: Math.max(0, fingerprints.length - (seed ? 0 : delivered.length)),
    });
  }

  /** Refuses a native cut when the journal cannot place every delivered message. */
  private assertJournalMapsDelivered(entry: LiveEntry): void {
    const covered = entry.journal.reduce((sum, item) => sum + item.covers, 0);
    if (covered !== entry.deliveredFingerprints.length) {
      throw new Error("the journal does not cover the delivered messages");
    }
  }

  /** Journal entry index containing delivered-message position `cut`. */
  private journalIndexAt(journal: readonly { covers: number }[], cut: number): number {
    let covered = 0;
    for (let i = 0; i < journal.length; i += 1) {
      const entry = journal[i] as { covers: number };
      if (cut < covered + entry.covers) return i;
      covered += entry.covers;
    }
    return journal.length - 1;
  }

  private trimToCut(entry: LiveEntry | RetiredEntry, cut: number): void {
    entry.deliveredFingerprints = entry.deliveredFingerprints.slice(0, cut);
    entry.deliveredImages = entry.deliveredImages.slice(0, cut);
    let covered = 0;
    const kept: { id?: string; covers: number }[] = [];
    for (const item of entry.journal ?? []) {
      if (covered + item.covers <= cut) {
        kept.push({ ...item });
        covered += item.covers;
      } else {
        break;
      }
    }
    entry.journal = entry.journal === undefined && kept.length === 0 ? undefined : kept;
    entry.messages = kept.length;
  }

  /**
   * Native fork (R16, boundary semantics N4): cut the Vibe session at the
   * boundary's journal edge and continue with trimmed lineage. The host
   * `session.forked` event names the CHILD session plus `parentID` and a
   * `{type: "before"|"through", messageID}` boundary; a bare string is
   * the legacy same-session `before` form. Child forks are recorded in
   * `pendingForks` and adopted on the child's first turn; the parent
   * entry is untouched. Any failure falls back to a seeded restart
   * (forkFallback / natural seed), never a hard error.
   */
  async applyFork(
    sessionID: string,
    boundary: string | ForkBoundaryInput,
    parentID?: string,
  ): Promise<void> {
    await this.ensureLoaded().catch(() => undefined);
    const parsed: ForkBoundaryInput =
      typeof boundary === "string" ? { type: "before", messageID: boundary } : boundary;
    const parentKey = parentID ?? sessionID;
    const childMode = parentKey !== sessionID;
    const work = async (): Promise<void> => {
      if (childMode) {
        const child = this.entries.get(sessionID);
        if (child !== undefined && child.vibeSessionId.length > 0) return;
        if (this.pendingForks.has(sessionID)) return;
      }
      const entry = this.entries.get(parentKey);
      if (entry === undefined) return;
      const index = this.boundaryIndex(parentKey, parsed.messageID, parsed.type);
      if (index === null) {
        if (!childMode) {
          entry.pendingForkCut = undefined;
          if (entry.kind === "live") entry.forkFallback = true;
          await this.persistAll().catch(() => undefined);
        }
        return;
      }
      if (entry.kind !== "live") {
        if (childMode) {
          // Open the parent to fork from it (its row carries the journal);
          // it stays live-idle afterwards and retires on the idle clock.
          const live = await this.openEntry(
            {
              sessionID: parentKey,
              cwd: entry.cwd,
              modelId: entry.modelId,
              prompt: [],
            },
            entry,
            { seed: false, restart: false, units: [], newFingerprints: [] },
          );
          const edge = this.edgeRetained(live.journal, index, parsed.type);
          if (edge === null) return;
          await this.applyForkLive(live, edge.retained, sessionID);
          return;
        }
        const edge = this.edgeRetained(entry.journal ?? [], index, parsed.type);
        entry.pendingForkCut = edge?.retained ?? 0;
        await this.persistAll().catch(() => undefined);
        return;
      }
      const edge = this.edgeRetained(entry.journal, index, parsed.type);
      if (edge === null) {
        if (!childMode) {
          entry.pendingForkCut = undefined;
          entry.forkFallback = true;
          await this.persistAll().catch(() => undefined);
        }
        return;
      }
      await this.applyForkLive(entry, edge.retained, childMode ? sessionID : undefined);
    };
    // A child fork reads the parent's journal: join the parent's queue so
    // a mid-turn parent settles first (PVLPM waits the same way). A
    // same-session fork joins that session's own queue for the same reason.
    await this.serialised(parentKey, work);
  }

  /** Per-session promise queue shared with `run()` (fork waits its turn). */
  private serialised(sessionID: string, work: () => Promise<void>): Promise<void> {
    return this.enqueue(sessionID, work);
  }

  private async applyForkLive(
    entry: LiveEntry,
    retained: number,
    childSessionID?: string,
  ): Promise<void> {
    try {
      if (retained < 1) throw new Error("fork retains no journal entry");
      this.assertJournalMapsDelivered(entry);
      entry = await this.ensureJournalIds(entry);
      const journal = entry.journal;
      const at = this.journalIndexAt(journal, retained - 1);
      const journalId = journal[at]?.id;
      if (journalId === undefined) throw new Error("no journal id at the fork boundary");
      if (childSessionID !== undefined) {
        // Raw fork on the parent connection: the facade `fork` would
        // switch the parent agent's active session to the child. Release
        // the forked session here so the child's own child can load it.
        const response = (await entry.agent.client.request("session/fork", {
          sessionId: entry.vibeSessionId,
          messageId: journalId,
          _meta: { messageId: journalId },
          cwd: entry.cwd,
          mcpServers: [...this.bridgeServers(entry.sessionID)],
        })) as { readonly sessionId?: unknown } | null;
        const forkedId =
          typeof response?.sessionId === "string" ? response.sessionId : undefined;
        if (forkedId === undefined) throw new Error("fork answer carries no session id");
        try {
          await entry.agent.client.request("session/close", { sessionId: forkedId });
        } catch {
          // Release is best-effort: a failed release surfaces as a load
          // failure on the child, which falls back to seeding.
        }
        if (this.pendingForks.size >= 50 && !this.pendingForks.has(childSessionID)) {
          const oldest = this.pendingForks.keys().next().value;
          if (oldest !== undefined) this.pendingForks.delete(oldest);
        }
        this.pendingForks.set(childSessionID, {
          vibeSessionId: forkedId,
          cwd: entry.cwd,
          deliveredFingerprints: entry.deliveredFingerprints.slice(0, retained),
          deliveredImages: entry.deliveredImages
            .slice(0, retained)
            .map((refs) => [...refs]),
          journal: journal.slice(0, at + 1).map((item) => ({ ...item })),
          messages: at + 1,
          foreign: [...entry.foreign],
        });
        return;
      }
      const parentId = entry.vibeSessionId;
      const forked = await entry.agent.fork(parentId, journalId, {
        mcpServers: this.bridgeServers(entry.sessionID),
      });
      try {
        await entry.agent.client.request("session/close", { sessionId: parentId });
      } catch {
        // The parent session may already be closed by the fork.
      }
      entry.vibeSessionId = forked.sessionId;
      entry.workspaceTrust = forked.workspaceTrust;
      this.trimToCut(entry, retained);
      entry.seedPending = false;
      entry.forkFallback = false;
      entry.behind = [];
      this.resetThinkingState(entry);
      await this.persistEntry(entry).catch(() => undefined);
    } catch {
      if (childSessionID !== undefined) return;
      entry.forkFallback = true;
      entry.pendingForkCut = undefined;
      await this.persistAll().catch(() => undefined);
    }
  }

  /**
   * Native revert (R16, entry semantics N4): `_rewind/to` removes the
   * named journal entry and everything after it (real runtime
   * semantics), so the entry removed is the one CONTAINING the target's
   * user position, and the retained lineage is the entries before it
   * (a packed entry goes whole; its remaining messages are redelivered
   * by the next prompt). The stored `pendingRevertCut` is that user
   * position - numerically equal to the pre-N4 "users before" count,
   * so rows written by older builds stay readable.
   */
  async applyRevert(sessionID: string, boundaryMessageID: string): Promise<void> {
    await this.serialised(sessionID, async () => {
      await this.ensureLoaded().catch(() => undefined);
      const entry = this.entries.get(sessionID);
      if (entry === undefined) return;
      const index = this.boundaryIndex(sessionID, boundaryMessageID, "rewind");
      if (index === null) {
        if (entry.kind === "live") entry.forkFallback = true;
        return;
      }
      if (entry.kind !== "live") {
        entry.pendingRevertCut = index;
        await this.persistAll().catch(() => undefined);
        return;
      }
      await this.applyRevertLive(entry, index);
    });
  }

  /**
   * Host cleared a staged revert (`session.revert.cleared`): drop any
   * staged cut and force the next turn to re-seed from restored history.
   */
  clearRevert(sessionID: string): Promise<void> {
    return this.serialised(sessionID, async () => {
      await this.ensureLoaded().catch(() => undefined);
      const entry = this.entries.get(sessionID);
      if (entry === undefined) return;
      const changed =
        entry.pendingRevertCut !== undefined ||
        (entry.kind === "live" && !entry.forkFallback);
      entry.pendingRevertCut = undefined;
      if (entry.kind === "live") entry.forkFallback = true;
      if (changed) await this.persistAll().catch(() => undefined);
    });
  }

  private async applyRevertLive(entry: LiveEntry, index: number): Promise<void> {
    try {
      this.assertJournalMapsDelivered(entry);
      entry = await this.ensureJournalIds(entry);
      const journal = entry.journal;
      const at = this.rewindEntryAt(journal, index);
      if (at === null) throw new Error("no journal entry contains the revert boundary");
      const journalId = journal[at.at]?.id;
      if (journalId === undefined) throw new Error("no journal id at the revert boundary");
      await entry.agent.rewindTo(entry.vibeSessionId, journalId);
      this.trimToCut(entry, at.retained);
      entry.behind = [];
      this.resetThinkingState(entry);
      await this.persistEntry(entry).catch(() => undefined);
    } catch {
      entry.forkFallback = true;
      entry.pendingRevertCut = undefined;
      await this.persistAll().catch(() => undefined);
    }
  }

  /**
   * Fills missing journal ids from a fresh load replay: retires the child,
   * loads on a new one (replay ids captured positionally), adopts the
   * reopened session, and persists the filled ids before returning the new
   * live entry. Callers use the returned entry rather than retaining the
   * disposed object. Best effort - callers fall back to seeding.
   */
  private async ensureJournalIds(entry: LiveEntry): Promise<LiveEntry> {
    if (entry.journal.every((item) => item.id !== undefined)) return entry;
    const retired = this.toRetired(entry, { keepInflight: true });
    if (!this.disposed) this.entries.set(entry.sessionID, retired);
    await this.disposeLive(entry);
    const reopened = await this.openEntry(
      {
        sessionID: entry.sessionID,
        cwd: entry.cwd,
        modelId: entry.modelId,
        prompt: [],
      },
      retired,
      { seed: false, restart: false, units: [], newFingerprints: [] },
    );
    // The reopened entry was built with an empty advertised tool list because
    // openEntry's synthetic input carries no tools; keep the session's
    // advertised tools so the rest of the turn stays consistent.
    reopened.advertTools = entry.advertTools;
    await this.persistEntry(reopened).catch(() => undefined);
    return reopened;
  }

  private bridgeServers(sessionID: string): readonly import("vibe-acp-client/vibe").McpServerEntry[] {
    return this.deps.bridge?.servers(sessionID) ?? [];
  }

  private sameCwd(left: string, right: string): boolean {
    const a = resolve(left);
    const b = resolve(right);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  /** Warms the prestart spare for a directory (R17); failures are notices. */
  warmSpare(cwd: string): void {
    if (this.deps.prestart === false || this.spareWarming || this.disposed) {
      return;
    }
    const work = this.warmSpareNow(cwd)
      .catch(() => undefined)
      .finally(() => {
        if (this.spareWarmPromise === work) this.spareWarmPromise = undefined;
      });
    this.spareWarmPromise = work;
  }

  private async warmSpareNow(cwd: string): Promise<void> {
    if (this.deps.prestart === false || this.spareWarming || this.disposed) {
      return;
    }
    if (this.spare !== undefined && this.spareAlive(this.spare.agent)) {
      return;
    }
    this.spareWarming = true;
    this.spareWarmCwd = cwd;
    const perfEnabled = this.deps.trace?.perfEnabled === true;
    const warmStart = perfEnabled ? performance.now() : 0;
    if (perfEnabled) {
      this.deps.trace?.recordPerf?.({ kind: "spare", event: "warm_start", durationMs: 0 });
    }
    const holder: {
      onEvent: ((event: SessionUpdateEvent) => void) | null;
      permission: PermissionHandler | null;
      elicitation: ((request: unknown) => Promise<unknown>) | null;
    } = { onEvent: null, permission: null, elicitation: null };
    try {
      if (this.spare !== undefined) {
        await this.disposeSpare(this.spare);
        if (this.disposed) return;
      }
      const createAgent = this.deps.createAgent ?? createVibeAgent;
      const agent = await createAgent({
        projectDir: cwd,
        // The spare is initialized NOW, so elicitation must be present at
        // construction or adopted sessions can never advertise it (F1):
        // dispatch through the holder, wired to the entry at adoption.
        handlers: {
          fs: false,
          terminal: false,
          ...(this.deps.elicitation === undefined
            ? {}
            : {
                elicitationCreate: (request: unknown) =>
                  (holder.elicitation?.(request) ??
                    Promise.resolve({ action: "decline" as const })) as never,
              }),
        },
        permissionHandler: (request) =>
          holder.permission?.(request) ?? Promise.resolve({ kind: "deny" as const }),
        onEvent: (event) => holder.onEvent?.(event),
        ...(this.deps.env === undefined ? {} : { env: this.deps.env }),
        ...(this.deps.executablePath === undefined ? {} : { executablePath: this.deps.executablePath }),
        ...(this.deps.agentArgs === undefined ? {} : { args: [...this.deps.agentArgs] }),
        ...(this.startedConfig() === undefined ? {} : { config: this.startedConfig() }),
      });
      if (this.disposed || this.spare !== undefined) {
        await agent.dispose().catch(() => undefined);
        if (perfEnabled) {
          this.deps.trace?.recordPerf?.({
            kind: "spare",
            event: "warm_discarded",
            durationMs: performance.now() - warmStart,
          });
        }
        return;
      }
      const untrack = this.deps.trackAgent?.(agent) ?? null;
      const spare: NonNullable<SessionRegistry["spare"]> = {
        agent,
        cwd,
        untrack,
        timer: null,
        holder,
      };
      this.spare = spare;
      this.armSpareIdle(spare);
      if (perfEnabled) {
        this.deps.trace?.recordPerf?.({
          kind: "spare",
          event: "warm_ready",
          durationMs: performance.now() - warmStart,
        });
      }
    } catch {
      if (perfEnabled) {
        this.deps.trace?.recordPerf?.({
          kind: "spare",
          event: "warm_failed",
          durationMs: performance.now() - warmStart,
        });
      }
      // A spare that fails to warm is replaced by the next real spawn.
    } finally {
      this.spareWarming = false;
      this.spareWarmCwd = undefined;
    }
  }

  /**
   * Waits for an in-flight matching-cwd spare warm when no other caller has
   * already claimed it. Respects the caller's AbortSignal without disturbing
   * the warming spare and removes listeners in all outcomes.
   */
  private async awaitMatchingSpareWarm(
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<"waited" | "lost_race" | "not_matching"> {
    const warm = this.spareWarmPromise;
    if (
      this.spare !== undefined ||
      !this.spareWarming ||
      warm === undefined ||
      this.spareWarmCwd === undefined ||
      !this.sameCwd(this.spareWarmCwd, cwd)
    ) {
      return "not_matching";
    }
    if (this.spareWarmWaiter) {
      return "lost_race";
    }
    if (isSignalAborted(signal)) throw abortErrorOf(signal as AbortSignal);
    this.spareWarmWaiter = true;
    let onAbort: (() => void) | undefined;
    try {
      if (signal === undefined) {
        await warm;
      } else {
        await new Promise<void>((resolveWait, rejectWait) => {
          onAbort = () => rejectWait(abortErrorOf(signal));
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          void warm.then(
            () => resolveWait(),
            () => resolveWait(),
          );
        });
      }
    } finally {
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
      this.spareWarmWaiter = false;
    }
    if (this.disposed) {
      throw new Error("vibe-agent: the session registry is disposed");
    }
    if (isSignalAborted(signal)) throw abortErrorOf(signal as AbortSignal);
    return "waited";
  }

  private armSpareIdle(spare: NonNullable<SessionRegistry["spare"]>): void {
    if (spare.timer !== null) clearTimeout(spare.timer);
    const timeoutMs = this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    spare.timer = null;
    if (!(timeoutMs > 0) || this.disposed) return;
    spare.timer = setTimeout(() => {
      if (this.spare === spare) {
        this.spare = undefined;
        void this.disposeSpare(spare);
      }
    }, timeoutMs);
    spare.timer.unref?.();
  }

  private spareAlive(agent: VibeAgent): boolean {
    const manager = agent.processManager as unknown as {
      readonly liveCount?: unknown;
      readonly liveHandles?: unknown;
    };
    if (typeof manager.liveCount === "number") return manager.liveCount > 0;
    if (typeof manager.liveHandles === "function") {
      try {
        const handles = (manager.liveHandles as () => unknown)();
        if (Array.isArray(handles)) {
          return handles.some(
            (handle) => (handle as { readonly running?: unknown }).running !== false,
          );
        }
      } catch {
        return true;
      }
    }
    return true;
  }

  private disposeSpare(
    spare: NonNullable<SessionRegistry["spare"]> | undefined = this.spare,
  ): Promise<void> {
    if (spare === undefined) return this.spareDisposePromise ?? Promise.resolve();
    if (spare.timer !== null) clearTimeout(spare.timer);
    spare.timer = null;
    if (this.spare === spare) this.spare = undefined;
    const perfEnabled = this.deps.trace?.perfEnabled === true;
    const disposeStart = perfEnabled ? performance.now() : 0;
    const work = (async (): Promise<void> => {
      try {
        await spare.agent.dispose();
      } catch {
        // Bounded teardown.
      }
      try {
        spare.untrack?.();
      } catch {
        // Untrack is best-effort during teardown.
      }
      if (perfEnabled) {
        this.deps.trace?.recordPerf?.({
          kind: "spare",
          event: "disposed",
          durationMs: performance.now() - disposeStart,
        });
      }
    })();
    this.spareDisposePromise = work;
    const clear = (): void => {
      if (this.spareDisposePromise === work) this.spareDisposePromise = undefined;
    };
    void work.then(clear, clear);
    return work;
  }

  private followSpare(cwd: string): void {
    if (this.deps.prestart === false) return;
    if (this.spare !== undefined && !this.sameCwd(this.spare.cwd, cwd)) {
      const stale = this.spare;
      void this.disposeSpare(stale).then(() => {
        if (!this.disposed) this.warmSpare(cwd);
      });
      return;
    }
    if (this.spare === undefined) this.warmSpare(cwd);
  }

  /** Foreign turns since the last delivered user message, rendered (R16). */
  private catchUpText(
    input: SessionRunInput,
    live: LiveEntry,
    planned: readonly PlannedMessage[],
  ): string {
    const snapshot = this.contexts.get(live.sessionID);
    if (snapshot === undefined) return "";
    const foreignIds = snapshot.messages
      .filter((m) => m.role === "assistant" && m.providerID !== undefined && m.providerID !== "vibe-agent" && m.id !== undefined)
      .map((m) => m.id as string)
      .filter((id) => !live.foreign.includes(id));
    if (foreignIds.length === 0) return "";
    // Anchor: prompt slice after the last delivered user message.
    const delivered = live.deliveredFingerprints;
    let anchor = 0;
    let userSeen = 0;
    let sliceFrom = 0;
    for (let i = 0; i < input.prompt.length; i += 1) {
      const message = input.prompt[i] as { role?: unknown };
      if (message.role !== "user") continue;
      const plannedMsg = planned[userSeen];
      userSeen += 1;
      if (plannedMsg !== undefined && delivered[userSeen - 1] === plannedMsg.fingerprint) {
        anchor = userSeen;
        sliceFrom = i + 1;
      }
    }
    if (anchor === 0) return "";
    const slice = input.prompt.slice(sliceFrom);
    if (slice.length === 0) return "";
    live.foreign = [...live.foreign, ...foreignIds];
    return renderPromptSlice(slice);
  }

  /**
   * Continuation of a parked bridged call (R15): the request's last tool
   * message carries the native result for the park id. Reply to Vibe,
   * resume the detached turn on this stream, then deliver any steered
   * user message the same request carried.
   */
  private async continueParked(
    live: LiveEntry,
    input: SessionRunInput,
  ): Promise<SessionRunResult> {
    const park = live.park as ParkState;
    const active = live.activeTurn;
    if (active === undefined) {
      live.park = undefined;
      live.activeTurn = undefined;
      live.turnInFlight = false;
      live.inflight = undefined;
      live.bridge.current = null;
      live.onEvent.current = null;
      live.turnSignal = undefined;
      live.recovering = false;
      throw new Error("vibe-agent: a bridged call was parked but its turn is gone; nothing was sent.");
    }
    const reply = extractToolReply(input.prompt, park.id);
    live.park = undefined;
    // Vibe resumes as soon as the reply lands, so its permission asks are
    // bound to this request (signal, agent) first.
    live.bridge.current = this.permissionBridgeFor(live, input);
    try {
      this.deps.bridge?.reply(live.sessionID, park.rpcId, reply);
    } catch {
      // The transport may be gone; the detached turn settles below.
    }
    const signal = input.signal;
    let abortHandler: (() => void) | undefined;
    let aborting = false;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      if (signal === undefined) return;
      const onAbort = (): void => {
        if (aborting) return;
        aborting = true;
        try {
          live.agent.cancel();
        } catch {
          // Best effort: the detached turn still settles through the race.
        }
        reject(abortErrorOf(signal));
      };
      abortHandler = onAbort;
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    abortPromise.catch(() => undefined);
    const converter = new TurnConverter();
    const continuationHandler = (event: SessionUpdateEvent): void => {
      if (live.recovering) return;
      this.noteAcceptance(live, event);
      live.tracker.observe(event);
      for (const part of converter.handle(event)) input.onPart?.(part);
    };
    live.onEvent.current = continuationHandler;
    live.turnSignal = signal;
    let followHandler: ((event: SessionUpdateEvent) => void) | undefined;
    let delivered = false;
    const commitDelivery = (): void => {
      if (delivered) return;
      delivered = true;
      this.journalDelivery(live, active.newFingerprints, active.inflight.seed === true);
      live.deliveredFingerprints = [...active.newFingerprints];
      live.deliveredImages = active.deliveredImagesNext;
      live.messages = active.messagesBefore + 1;
      live.inflight = undefined;
      live.behind = [];
      live.unplaced = false;
      live.seedPending = false;
    };
    try {
      let result: Awaited<typeof active.completion>;
      try {
        result = await Promise.race([active.completion, abortPromise]);
      } catch (error) {
        if (signal?.aborted === true || aborting) {
          const abortError = abortErrorOf(signal as AbortSignal);
          const outcome = await waitForCompletion(active.completion, 1_000);
          commitDelivery();
          live.tracker.settle(undefined);
          if (outcome.kind === "resolved") {
            live.activeTurn = undefined;
            live.turnInFlight = false;
            this.touch(live, input.sessionID);
            await this.persistAfterSettle(live).catch(() => undefined);
          } else {
            await this.handleDispatchFailure(live, abortError).catch(() => undefined);
          }
          throw abortError;
        }
        commitDelivery();
        live.tracker.settle(undefined);
        await this.handleDispatchFailure(live, error);
        live.activeTurn = undefined;
        throw isAllowanceExhausted(error) ? translatedAllowanceError(live.balance, error) : error;
      }
      for (const part of converter.finishParts()) input.onPart?.(part);
      const usage = live.tracker.settle(result.usage);
      commitDelivery();
      live.turnInFlight = false;
      live.activeTurn = undefined;
      this.touch(live, input.sessionID);
      await this.persistAfterSettle(live);
      this.refreshBalance(live);

      // A steered user message in the same request follows as its own prompt.
      const planned = plannedMessagesOf(input.prompt).messages;
      const { start, aligned } = followUpStart(
        live.deliveredFingerprints,
        planned,
        userMessagesBeforeResult(input.prompt, park.id),
      );
      const fresh = planned.slice(start);
      if (fresh.length === 0) {
        return {
          text: active.converter.text + converter.text,
          content: [...active.converter.content, ...converter.content],
          stopReason: result.stopReason,
          usage,
        };
      }
      // It is a new prompt, so it passes the gate on the figure after the
      // turn above; a refusal leaves it undelivered for the next request.
      await this.allowanceGate(live);
      const followText = fresh.map((m) => m.text).join("\n\n");
      const followFingerprints = planned.map((m) => m.fingerprint);
      const followLastText = fresh[fresh.length - 1]?.text ?? followText;
      const followConverter = new TurnConverter();
      followHandler = (event: SessionUpdateEvent): void => {
        if (live.recovering) return;
        this.noteAcceptance(live, event);
        live.tracker.observe(event);
        for (const part of followConverter.handle(event)) input.onPart?.(part);
      };
      // One image list per user message, parallel to the fingerprints: keep
      // the recorded lists for delivered messages, then add the new ones.
      const forwardImages = this.forwardsImages(live, input.modelId);
      const followImages = planned.map((message, index): ImageRef[] => {
        if (aligned && index < start) return live.deliveredImages[index] ?? [];
        if (!forwardImages) return [];
        return message.images.map((image) => this.storeImage(image));
      });
      const followRefs = followImages.slice(start).flat().slice(0, MAX_IMAGES_PER_PROMPT);
      const followBlocks = this.imageBlocks(live, followText, followRefs, false, planned);
      live.onEvent.current = followHandler;
      live.turnSignal = signal;
      live.turnInFlight = true;
      live.tracker.beginTurn();
      live.inflight = {
        deliveredFingerprints: followFingerprints,
        imageRefs: followRefs,
        messagesBefore: live.messages,
        lastText: followLastText,
        seed: false,
      };
      try {
        await this.persistEntry(live);
      } catch (error) {
        live.inflight = undefined;
        throw new Error(
          `vibe-agent: delivery state could not be recorded before dispatch (${errorText(error)}); nothing was sent.`,
        );
      }
      if (this.disposed) {
        live.inflight = undefined;
        throw new Error("vibe-agent: the session registry is disposed; nothing was sent.");
      }
      if (signal?.aborted === true) {
        live.inflight = undefined;
        await this.persistEntry(live).catch(() => undefined);
        throw abortErrorOf(signal);
      }
      try {
        const followResult = await live.agent.runTask(followBlocks, {
          ...(signal === undefined ? {} : { signal }),
        });
        for (const part of followConverter.finishParts()) input.onPart?.(part);
        const followUsage = live.tracker.settle(followResult.usage);
        live.journal.push({ covers: fresh.length });
        live.deliveredFingerprints = followFingerprints;
        live.deliveredImages = followImages;
        live.inflight = undefined;
        live.messages += 1;
        live.turnInFlight = false;
        await this.persistAfterSettle(live).catch(() => undefined);
        this.refreshBalance(live);
        return {
          text: active.converter.text + converter.text + followConverter.text,
          content: [...active.converter.content, ...converter.content, ...followConverter.content],
          stopReason: followResult.stopReason,
          usage: followUsage,
        };
      } catch (error) {
        live.tracker.settle(undefined);
        await this.handleDispatchFailure(live, error, followImages).catch(() => undefined);
        throw isAllowanceExhausted(error) ? translatedAllowanceError(live.balance, error) : error;
      }
    } finally {
      if (signal !== undefined && abortHandler !== undefined) {
        signal.removeEventListener("abort", abortHandler);
      }
      if (
        live.onEvent.current === continuationHandler ||
        live.onEvent.current === followHandler
      ) {
        live.onEvent.current = null;
      }
      if (live.activeTurn === active) live.activeTurn = undefined;
      live.bridge.current = null;
      live.turnInFlight = false;
      live.turnSignal = undefined;
      live.recovering = false;
      if (
        !this.disposed &&
        this.entries.get(live.sessionID) === live &&
        live.park === undefined
      ) {
        this.touch(live, input.sessionID);
      }
    }
  }

  private async turn(
    input: SessionRunInput,
    trace: TurnTraceState,
  ): Promise<SessionRunResult> {
    if (this.disposed) {
      throw new Error("vibe-agent: the session registry is disposed");
    }
    const perf = trace.perf;
    const storeLoadStart = perf === undefined ? 0 : performance.now();
    await this.ensureLoaded();
    if (perf !== undefined) perf.storeLoadMs += performance.now() - storeLoadStart;
    if (this.disposed) {
      throw new Error("vibe-agent: the session registry is disposed");
    }
    const choose = (reason: TurnReason, force = false): void => {
      if (force || trace.reason === null) trace.reason = reason;
    };
    const advertTools = this.advertisedToolsFor(input.tools);
    this.advertisedPending.set(input.sessionID, advertTools);
    const planned = plannedMessagesOf(input.prompt).messages;
    let entry = this.entries.get(input.sessionID);
    if (entry?.stale === true) {
      choose("refused_stale", true);
      trace.refused = true;
      throw new Error(
        "vibe-agent: this session's delivery state could not be proven after an interrupted turn, so it is refused rather than risking a duplicate. Start a new OpenCode session to continue.",
      );
    }
    let wakes = input.wakes;
    if (input.wakes !== undefined) {
      const committed = new Set(entry?.committedWakes ?? []);
      const dropped = input.wakes.filter((id) => committed.has(id));
      if (dropped.length > 0) {
        wakes = input.wakes.filter((id) => !committed.has(id));
        this.deps.onNotice?.(
          "warning",
          `vibe-agent: dropped ${dropped.length} background result wake${dropped.length === 1 ? "" : "s"} that ${dropped.length === 1 ? "was" : "were"} already delivered; continuing the turn.`,
        );
      }
    }
    // Pending lineage branches (R16) apply before planning when live.
    if (entry?.kind === "live") {
      if (entry.pendingForkCut !== undefined) {
        const cut = entry.pendingForkCut;
        entry.pendingForkCut = undefined;
        await this.applyForkLive(entry, cut);
      } else if (entry.pendingRevertCut !== undefined) {
        const cut = entry.pendingRevertCut;
        entry.pendingRevertCut = undefined;
        await this.applyRevertLive(entry, cut);
      }
      entry = this.entries.get(input.sessionID) ?? entry;
    }
    // N4: a native fork handed this child its Vibe session before its
    // first turn. Materialize it as the retired row openEntry resumes
    // from (session/load on the child's own child); a failed load keeps
    // the existing re-seed fallback.
    if (entry === undefined) {
      const pending = this.pendingForks.get(input.sessionID);
      if (pending !== undefined) {
        this.pendingForks.delete(input.sessionID);
        entry = {
          kind: "retired",
          vibeSessionId: pending.vibeSessionId,
          cwd: pending.cwd,
          modelId: input.modelId,
          thinking: null,
          deliveredFingerprints: [...pending.deliveredFingerprints],
          deliveredImages: pending.deliveredImages.map((refs) => [...refs]),
          messages: pending.messages,
          behind: [],
          journal: pending.journal.map((item) => ({ ...item })),
          foreign: [...pending.foreign],
          pendingWakes: [],
          committedWakes: [],
        };
      }
    }
    let plan = planDelivery(this.stateOf(entry), planned);
    if (entry?.kind === "live") {
      if (entry.forkFallback) choose("rebuilt_fork_fallback", true);
      else if (plan.restart) {
        choose(
          entry.unplaced ? "rebuilt_history_unplaced" : "rebuilt_transcript_diverged",
          true,
        );
      } else choose("reused", true);
    } else if (entry?.kind === "retired") {
      if (entry.unplaced === true) choose("rebuilt_history_unplaced", true);
      else if (plan.restart) choose("rebuilt_transcript_diverged", true);
    }
    let forkFallbackSeed =
      (entry?.kind === "live" && entry.forkFallback) || plan.restart;

    if (entry?.kind === "live" && (plan.restart || entry.forkFallback)) {
      entry.forkFallback = false;
      await this.disposeLive(entry);
      this.entries.delete(input.sessionID);
      entry = undefined;
    }
    if (entry?.kind !== "live") {
      entry = await this.openEntry(input, entry, plan, choose, perf);
      if (entry.forkFallback) choose("rebuilt_fork_fallback", true);
      // Opening may have confirmed an inflight delivery (or seeded fresh);
      // re-plan against the state that is actually live now.
      plan = planDelivery(this.stateOf(entry), planned);
      // A cut that failed while reopening left the undone turns in Vibe.
      if ((plan.restart || entry.forkFallback) && !entry.seedPending) {
        forkFallbackSeed = true;
        choose(
          entry.forkFallback
            ? "rebuilt_fork_fallback"
            : entry.unplaced
              ? "rebuilt_history_unplaced"
              : "rebuilt_transcript_diverged",
          true,
        );
        await this.disposeLive(entry);
        this.entries.delete(input.sessionID);
        entry = await this.openEntry(input, undefined, plan, choose, perf);
        if (entry.forkFallback) choose("rebuilt_fork_fallback", true);
        plan = planDelivery(this.stateOf(entry), planned);
      }
    } else if (perf !== undefined && perf.sessionOpenKind === "none") {
      perf.sessionOpenKind = "reused";
    }
    let live = entry as LiveEntry;
    choose("reused");
    live.advertTools = advertTools;
    this.advertisedPending.delete(input.sessionID);

    const restartFreshSeeded = async (): Promise<void> => {
      await this.disposeLive(live);
      this.entries.delete(input.sessionID);
      live = await this.openEntry(
        input,
        undefined,
        { seed: true, restart: true, units: [], newFingerprints: plan.newFingerprints },
        choose,
        perf,
      );
      live.advertTools = advertTools;
    };

    const configStart = perf === undefined ? 0 : performance.now();
    let configRejectionRestarted = false;
    for (;;) {
      let rejection: ConfigOptionRejectedError | undefined;
      let subject = "";

      // Agent-pin reset (F10, live-diagnosed 2026-12-12): a session opened
      // under a named Vibe agent that pins `active_model` (project
      // `.vibe/config.toml` default_agent) never reflects model writes -
      // every snapshot shows the pinned model, so confirmation fails
      // permanently (the F9 screenshot). Resetting the agent to `default`
      // is itself a confirmed write; the snapshot changes under us, so
      // force the model (and thinking) writes below to re-confirm.
      const pinnedAgentId = agentResetOptionId(live.agent.session.active?.configOptions);
      if (pinnedAgentId !== null) {
        try {
          if (perf !== undefined) perf.agentResetWrites += 1;
          await live.agent.setConfigOption(pinnedAgentId, "default");
          live.modelId = "";
          this.resetThinkingState(live);
        } catch (error) {
          if (!(error instanceof ConfigOptionRejectedError)) throw error;
          rejection = error;
          subject = "resetting the pinned agent";
        }
      }

      // Model / thinking pinning: a fresh child writes both (its
      // modelId/thinking start empty, and Vibe persists both in shared user
      // config, so an unwritten value could be another session's pick);
      // later turns repeat the write only when the value changed. Thinking is
      // resolved against the LIVE session's advertised option, never the
      // possibly stale catalogue cache. A rejection of this exact advertised
      // thinking option/value is recorded once per session/model and the turn
      // proceeds once without replaying the prompt; the effective level may
      // still differ from the requested one.
      if (rejection === undefined && live.modelId !== input.modelId) {
        try {
          if (perf !== undefined) perf.modelWrites += 1;
          await live.agent.setModel(input.modelId);
          live.modelId = input.modelId;
          this.resetThinkingState(live);
        } catch (error) {
          if (!(error instanceof ConfigOptionRejectedError)) throw error;
          rejection = error;
          subject = `selecting model "${input.modelId}"`;
        }
      }
      if (rejection === undefined) break;
      if (configRejectionRestarted) throw rejection;
      configRejectionRestarted = true;
      this.deps.onNotice?.(
        "warning",
        `vibe-agent: ${subject} was rejected by vibe-acp; starting a fresh seeded Vibe session instead.`,
      );
      await restartFreshSeeded();
    }
    if (!live.thinkingPinned) {
      const configOptions = live.agent.session.active?.configOptions;
      const option = thinkingConfigOption(configOptions);
      const levels = option?.options?.map((choice) => choice.value) ?? [];
      const defaultLevel =
        typeof option?.value === "string" ? option.value : undefined;
      const resolution = resolveThinking(
        input.thinking,
        levels,
        defaultLevel,
      );
      if (resolution.level === null) {
        live.thinking = null;
        if (
          input.thinking !== undefined &&
          input.thinking !== null &&
          input.thinking !== "off" &&
          !live.thinkingWarned
        ) {
          live.thinkingWarned = true;
          this.deps.onNotice?.(
            "warning",
            `thinking level "${input.thinking}" is not available for model "${input.modelId}"; no thinking option was sent`,
          );
        }
      } else {
        if (resolution.clamped && !live.thinkingWarned) {
          live.thinkingWarned = true;
          this.deps.onNotice?.(
            "warning",
            `thinking level "${String(resolution.requested)}" is not advertised for model "${input.modelId}"; using "${resolution.level}"`,
          );
        }
      }
      if (resolution.level !== null && resolution.level !== live.thinking) {
        const optionId = option?.id ?? thinkingOptionId(configOptions);
        live.pendingThinking = resolution.level;
        live.pendingThinkingEchoed = false;
        let invalidatedDuringWrite = false;
        try {
          if (perf !== undefined) perf.thinkingWrites += 1;
          const confirmed = await live.agent.setConfigOption(optionId, resolution.level);
          if (
            live.modelId !== input.modelId ||
            isSignalAborted(input.signal) ||
            (live.pendingThinkingEchoed && confirmed.value !== resolution.level)
          ) {
            invalidatedDuringWrite = true;
          } else {
            live.thinking = resolution.level;
          }
        } catch (error) {
          if (
            !(error instanceof ConfigOptionRejectedError) ||
            error.configId !== optionId ||
            error.value !== resolution.level
          ) {
            if (live.pendingThinkingEchoed) {
              invalidatedDuringWrite = true;
            }
            throw error;
          }
          if (live.modelId !== input.modelId || live.pendingThinkingEchoed) {
            // An echo or drift arrived during a rejected write: invalidate
            // fully instead of keeping a speculative match or pin.
            invalidatedDuringWrite = true;
          } else {
            live.thinkingPinned = true;
            live.thinking = null;
          }
          this.deps.onNotice?.(
            "warning",
            `thinking level "${resolution.level}" for model "${input.modelId}" was rejected by vibe-acp; continuing without applying it (Vibe may pin thinking in shared configuration)`,
          );
        } finally {
          live.pendingThinking = null;
          live.pendingThinkingEchoed = false;
          if (invalidatedDuringWrite) {
            live.modelId = "";
            this.resetThinkingState(live);
            live.checkedModel = undefined;
          }
        }
      }
    }
    if (perf !== undefined) perf.configWriteMs += performance.now() - configStart;
    if (isSignalAborted(input.signal)) throw abortErrorOf(input.signal as AbortSignal);

    await this.allowanceGate(live, perf);

    const seedNow = live.seedPending;
    if (!seedNow && !plan.seed && plan.mirrorHash !== undefined) {
      await this.mirror(live, input.signal);
      if (isSignalAborted(input.signal)) throw abortErrorOf(input.signal as AbortSignal);
      live.mirroredHash = plan.mirrorHash;
      // Compacting is a model call too: judge this turn on the spend after it.
      await this.allowanceGate(live, perf);
    }

    // Build the delivery: seed text or incremental units, plus image
    // blocks for the messages this prompt actually carries.
    const seed = seedNow || plan.seed;
    const forwardImages = this.forwardsImages(live, input.modelId);
    const deliveredImages: ImageRef[][] = planned.map((message) => {
      if (!forwardImages) return [];
      return message.images.map((image) => this.storeImage(image));
    });
    const forwardedRefs: ImageRef[] = [];
    const collectForwarded = (refs: readonly ImageRef[]): void => {
      for (const ref of refs) {
        if (forwardedRefs.length >= MAX_IMAGES_PER_PROMPT) return;
        forwardedRefs.push(ref);
      }
    };
    // Foreign catch-up (R16): turns other providers produced after the
    // last delivered user message ride ahead of this turn's units.
    let catchUpText = "";
    if (!seed) {
      catchUpText = this.catchUpText(input, live, planned);
    }
    let taskText: string;
    if (seed) {
      taskText = promptToTask(
        input.prompt,
        input.maxTaskChars,
        resolveInstructionSources(input.cwd, live.workspaceTrust),
      );
      for (const refs of deliveredImages) collectForwarded(refs);
    } else {
      taskText = [
        ...(catchUpText.length > 0 ? [catchUpText] : []),
        ...plan.units.map((unit) => unit.text),
      ].join("\n\n");
      for (const unit of plan.units) {
        if (unit.messageIndex !== undefined) {
          collectForwarded(deliveredImages[unit.messageIndex] ?? []);
        }
      }
      if (taskText.trim().length === 0) {
        live.deliveredFingerprints = [...plan.newFingerprints];
        live.deliveredImages = deliveredImages;
        live.behind = [];
        this.touch(live, input.sessionID);
        await this.persistEntry(live).catch(() => undefined);
        return { text: "", content: [], stopReason: "end_turn", usage: EMPTY_USAGE };
      }
    }
    const blocks = this.imageBlocks(live, taskText, forwardedRefs, seed, planned);

    // Inflight marker BEFORE dispatch; a persist failure sends nothing.
    const lastText = seed
      ? (planned[planned.length - 1]?.text ?? "")
      : (plan.units[plan.units.length - 1]?.text ?? planned[planned.length - 1]?.text ?? "");
    live.inflight = {
      deliveredFingerprints: [...plan.newFingerprints],
      imageRefs: [...forwardedRefs],
      messagesBefore: live.messages,
      lastText,
      seed,
    };
    const prePersistStart = perf === undefined ? 0 : performance.now();
    try {
      await this.persistEntry(live);
    } catch (error) {
      if (perf !== undefined) perf.preDispatchPersistMs += performance.now() - prePersistStart;
      live.inflight = undefined;
      throw new Error(
        `vibe-agent: delivery state could not be recorded before dispatch (${errorText(error)}); nothing was sent.`,
      );
    }
    if (perf !== undefined) perf.preDispatchPersistMs += performance.now() - prePersistStart;
    // Shutdown may have started before the marker was written (persistEntry
    // is a no-op once disposed): nothing is dispatched unrecorded.
    if (this.disposed) {
      live.inflight = undefined;
      throw new Error("vibe-agent: the session registry is disposed; nothing was sent.");
    }
    // An abort may land while the marker is being persisted; nothing has
    // been dispatched yet, so clear the marker instead of retiring the
    // session as unverified.
    if (isSignalAborted(input.signal)) {
      live.inflight = undefined;
      await this.persistEntry(live).catch(() => undefined);
      throw abortErrorOf(input.signal as AbortSignal);
    }
    const deliveredImagesNext = seed || opensNewCheckpoint(live.deliveredFingerprints, planned)
      ? deliveredImages
      : [
          ...live.deliveredImages,
          ...planned.slice(live.deliveredFingerprints.length).map((_, i) => {
            const idx = live.deliveredFingerprints.length + i;
            return deliveredImages[idx] ?? [];
          }),
        ];

    const converter = new TurnConverter();
    live.bridge.current = this.permissionBridgeFor(live, input);
    live.onEvent.current = (event) => {
      if (live.recovering) return;
      let firstTextAt: number | null = null;
      if (perf !== undefined && perf.promptDispatchedAt !== null) {
        const now = performance.now();
        if (perf.promptDispatchToFirstEventMs === null) {
          perf.promptDispatchToFirstEventMs = now - perf.promptDispatchedAt;
          perf.firstEventCategory = classifySessionUpdate(event);
        }
        if (perf.promptDispatchToFirstTextMs === null && isNonEmptyTextUpdate(event)) {
          perf.promptDispatchToFirstTextMs = now - perf.promptDispatchedAt;
          firstTextAt = now;
        }
      }
      this.noteAcceptance(live, event);
      live.tracker.observe(event);
      for (const part of converter.handle(event)) {
        input.onPart?.(part);
        if (
          perf !== undefined &&
          firstTextAt !== null &&
          perf.firstTextToForwardMs === null &&
          input.onPart !== undefined &&
          part.type === "text-delta" &&
          part.delta.length > 0
        ) {
          perf.firstTextToForwardMs = performance.now() - firstTextAt;
        }
      }
    };
    live.turnSignal = input.signal;
    live.turnTrace = trace;
    try {
      live.tracker.beginTurn();
      // Idle retirement must never fire mid-turn (F2): disarm the settle
      // timer from the previous turn and mark this dispatch in flight.
      if (live.idleTimer !== null) clearTimeout(live.idleTimer);
      live.idleTimer = null;
      live.turnInFlight = true;
      live.acceptedTurn = false;
      live.pendingSteers.clear();
      if (seed && forkFallbackSeed) {
        for (const part of converter.announceNotice(
          "The Vibe session was restarted and re-seeded from the visible history.\n",
        )) {
          input.onPart?.(part);
        }
      }
      if (perf !== undefined) perf.promptDispatchedAt = performance.now();
      const completion = this.dispatchWithRecovery(live, blocks, input.signal);
      let parkResolve!: () => void;
      const parkPromise = new Promise<void>((resolvePark) => {
        parkResolve = resolvePark;
      });
      live.activeTurn = {
        completion,
        converter,
        onPart: input.onPart,
        streaming: input.onPart !== undefined,
        parkedResolve: parkResolve,
        bridgedParked: false,
        inflight: live.inflight as InflightRecord,
        deliveredImagesNext,
        newFingerprints: plan.newFingerprints,
        messagesBefore: live.messages,
      };
      const raced = await Promise.race([
        completion.then(
          (res) => ({ res }),
          (err: unknown) => ({ err }),
        ),
        parkPromise.then(() => ({ parked: true as const })),
      ]);
      if (perf !== undefined && perf.promptDispatchedAt !== null) {
        perf.promptDispatchToDoneMs = performance.now() - perf.promptDispatchedAt;
      }
      if ("parked" in raced) {
        return {
          text: converter.text,
          content: converter.content,
          stopReason: "tool_calls",
          usage: live.tracker.snapshot(),
          parked: true,
        };
      }
      if ("err" in raced) throw raced.err;
      const result = raced.res;
      for (const part of converter.finishParts()) input.onPart?.(part);
      const usage = live.tracker.settle(result.usage);
      this.journalDelivery(live, plan.newFingerprints, seed);
      live.deliveredFingerprints = [...plan.newFingerprints];
      live.deliveredImages = deliveredImagesNext;
      live.messages = (live.inflight?.messagesBefore ?? live.messages) + 1;
      live.inflight = undefined;
      live.behind = [];
      live.unplaced = false;
      live.seedPending = false;
      if (wakes !== undefined) {
        live.committedWakes = [...new Set([...live.committedWakes, ...wakes])];
        live.pendingWakes = live.pendingWakes.filter((id) => !wakes?.includes(id));
      }
      this.touch(live, input.sessionID);
      const settled = {
        text: converter.text,
        content: converter.content,
        stopReason: result.stopReason,
        usage,
      };
      const postPersistStart = perf === undefined ? 0 : performance.now();
      await this.persistAfterSettle(live);
      if (perf !== undefined) perf.postSettlePersistMs += performance.now() - postPersistStart;
      this.refreshBalance(live);
      return settled;
    } catch (error) {
      if (
        perf !== undefined &&
        perf.promptDispatchedAt !== null &&
        perf.promptDispatchToDoneMs === null
      ) {
        perf.promptDispatchToDoneMs = performance.now() - perf.promptDispatchedAt;
      }
      await this.handleDispatchFailure(live, error);
      throw isAllowanceExhausted(error)
        ? translatedAllowanceError(live.balance, error)
        : error;
    } finally {
      if (live.park === undefined) {
        live.bridge.current = null;
        live.onEvent.current = null;
        live.activeTurn = undefined;
        live.turnInFlight = false;
      }
      // Parked: the turn is still in flight on the detached completion;
      // turnInFlight stays true until continueParked settles it, and the
      // permission bridge stays up for asks made meanwhile.
      live.turnSignal = undefined;
      live.recovering = false;
      if (
        live.park === undefined &&
        !this.disposed &&
        this.entries.get(live.sessionID) === live &&
        !live.turnInFlight
      ) {
        this.touch(live, input.sessionID);
      }
    }
  }

  /**
   * Dispatches one prompt, recovering from a stale-turn refusal: cancel
   * once, drop the abandoned turn's updates, and resend the identical
   * blocks under bounded backoff while the refusal stays that one.
   */
  private async dispatchWithRecovery(
    live: LiveEntry,
    blocks: readonly PromptBlock[],
    signal: AbortSignal | undefined,
  ): Promise<{ stopReason: string; usage?: import("vibe-acp-client/vibe").PromptResult["usage"] }> {
    let cancelled = false;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await live.agent.runTask(blocks, {
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (!isStaleTurn(error) || attempt >= RECOVERY_BACKOFF_MS.length) throw error;
        if (!cancelled) {
          cancelled = true;
          live.recovering = true;
          try {
            live.agent.cancel();
          } catch {
            // Cancel is best effort; the resend waits below regardless.
          }
        }
        await delay(RECOVERY_BACKOFF_MS[attempt] as number);
        if (signal?.aborted === true) throw error;
        live.recovering = false;
        // A resend that Vibe admits streams its own updates; delivery
        // evidence before the resend belonged to the abandoned turn.
        live.tracker.beginTurn();
      }
    }
  }

  /** Host permission asks for one request's turn; null without a host surface. */
  private permissionBridgeFor(
    live: LiveEntry,
    input: SessionRunInput,
  ): LiveEntry["bridge"]["current"] {
    if (this.deps.permission === undefined) return null;
    return createPermissionBridge({
      assert: (assertInput) =>
        this.deps.permission?.permission.assert(assertInput) ??
        Promise.reject(new Error("permission surface unavailable")),
      context: {
        sessionID: input.sessionID,
        cwd: input.cwd,
        ...(input.agentName === undefined ? {} : { agent: input.agentName }),
      },
      hostTools: live.advertTools.map((tool) => tool.name),
      signal: input.signal ?? new AbortController().signal,
    });
  }

  /** Settles a failed dispatch by failure class (see header failure rules). */
  private async handleDispatchFailure(
    live: LiveEntry,
    error: unknown,
    imagesNext: ImageRef[][] | undefined = live.activeTurn?.deliveredImagesNext,
  ): Promise<void> {
    live.turnInFlight = false;
    if (this.disposed) {
      // disposeAll may not have snapshotted this entry yet: only proven
      // non-delivery may clear the marker.
      if (
        (isAllowanceExhausted(error) && !live.tracker.turnWorked) ||
        isPreAdmission(error, live.tracker.turnWorked)
      ) {
        live.inflight = undefined;
      }
      return;
    }
    if (isAllowanceExhausted(error)) {
      // The held figure was behind, so the next gate reads a new one.
      live.checkedModel = undefined;
      // A limit reached partway through a turn: Vibe already worked on the
      // prompt, and sending it again could run it twice.
      if (live.tracker.turnWorked) this.commitInflight(live, imagesNext);
      live.inflight = undefined;
      await this.persistEntry(live).catch(() => undefined);
      return;
    }
    if (isPreAdmission(error, live.tracker.turnWorked)) {
      live.inflight = undefined;
      // A child that lost the session would refuse every later prompt too:
      // fall through and retire it, so the next turn opens the session again.
      if (!isSessionGone(error)) {
        await this.persistEntry(live).catch(() => undefined);
        return;
      }
    }
    // Unknown outcome: keep the marker, retire the child. The next turn
    // must prove delivery against a replay before sending anything.
    const retired = this.toRetired(live, { keepInflight: true });
    if (this.disposed) return;
    this.entries.set(live.sessionID, retired);
    await this.disposeLive(live);
    if (!this.disposed) await this.persistAll().catch(() => undefined);
  }

  /** Records the in-flight prompt as delivered when its turn failed midway. */
  private commitInflight(live: LiveEntry, imagesNext: ImageRef[][] | undefined): void {
    const inflight = live.inflight;
    if (inflight === undefined) return;
    this.journalDelivery(live, inflight.deliveredFingerprints, inflight.seed === true);
    live.deliveredFingerprints = [...inflight.deliveredFingerprints];
    if (imagesNext !== undefined) live.deliveredImages = imagesNext;
    live.messages = inflight.messagesBefore + 1;
    live.behind = [];
    live.unplaced = false;
    live.seedPending = false;
  }

  /** Runtime capability, catalogue vision and an attachment store must agree. */
  private forwardsImages(live: LiveEntry, modelId: string): boolean {
    const runtimeImage =
      (live.agent.ledger.raw as { agentCapabilities?: { promptCapabilities?: { image?: unknown } } })
        .agentCapabilities?.promptCapabilities?.image === true;
    const visionOk = this.deps.visionForModel?.(modelId) !== false;
    return runtimeImage && visionOk && this.deps.attachments !== undefined;
  }

  private imageBlocks(
    live: LiveEntry,
    text: string,
    refs: readonly ImageRef[],
    seed: boolean,
    planned: readonly { readonly text: string }[],
  ): PromptBlock[] {
    const blocks: PromptBlock[] = [{ type: "text", text }];
    void live;
    void seed;
    void planned;
    for (const ref of refs) {
      const store = this.deps.attachments;
      if (store === undefined) break;
      const bytes = store.get(ref);
      if (bytes === null) {
        // A reference whose payload vanished must never silently degrade
        // the prompt: the caller stored it moments ago in this turn (or
        // it was recovered during confirm), so absence is corruption.
        throw new Error(
          `vibe-agent: stored image attachment ${ref.sha256.slice(0, 12)} is missing or corrupted; refusing to send the prompt without its original attachments.`,
        );
      }
      blocks.push({ type: "image", data: bytes.toString("base64"), mimeType: ref.mediaType });
    }
    return blocks;
  }

  private storeImage(image: ExtractedImage): ImageRef {
    const store = this.deps.attachments as AttachmentStore;
    if (store.totalBytes() > MAX_ATTACHMENT_STORE_BYTES) {
      this.sweepAttachments();
    }
    return store.put(image.bytes, image.mediaType);
  }

  private async openEntry(
    input: SessionRunInput,
    existing: Entry | undefined,
    plan: DeliveryPlan,
    onReason?: (reason: TurnReason, force?: boolean) => void,
    perf?: TurnPerfState,
  ): Promise<LiveEntry> {
    if (this.disposed) {
      throw new Error("vibe-agent: the session registry is disposed");
    }
    const createAgent = this.deps.createAgent ?? createVibeAgent;
    let entry: LiveEntry = {
      kind: "live",
      sessionID: input.sessionID,
      ...(existing?.workspaceTrust === undefined
        ? {}
        : { workspaceTrust: existing.workspaceTrust }),
      agent: null as unknown as VibeAgent,
      untrack: null,
      vibeSessionId: "",
      cwd: input.cwd,
      modelId: "",
      thinking: null,
      thinkingPinned: false,
      thinkingWarned: false,
      pendingThinking: null,
      pendingThinkingEchoed: false,
      deliveredFingerprints: [...(existing?.deliveredFingerprints ?? [])],
      deliveredImages: (existing?.deliveredImages ?? []).map((refs) => [...refs]),
      messages: existing?.messages ?? 0,
      behind: existing?.behind ?? [],
      ...(existing?.mirroredHash === undefined ? {} : { mirroredHash: existing.mirroredHash }),
      unplaced: existing?.unplaced ?? false,
      seedPending: false,
      tracker: new UsageTracker(existing?.kind === "retired" ? existing.baseline : undefined),
      spend:
        existing?.kind === "retired" && existing.spend !== undefined
          ? existing.spend
          : { ...NOTHING },
      inflight: existing?.inflight,
      stale: existing?.stale ?? false,
      recovering: false,
      replayTexts: null,
      replayIds: [],
      journal: (existing?.journal ?? []).map((item) => ({ ...item })),
      foreign: [...(existing?.foreign ?? [])],
      pendingWakes: [...(existing?.pendingWakes ?? [])],
      committedWakes: [...(existing?.committedWakes ?? [])],
      ...(existing?.pendingForkCut === undefined
        ? {}
        : { pendingForkCut: existing.pendingForkCut }),
      ...(existing?.pendingRevertCut === undefined
        ? {}
        : { pendingRevertCut: existing.pendingRevertCut }),
      forkFallback: false,
      advertTools: this.advertisedToolsFor(input.tools),
      pendingSteers: new Set<string>(),
      acceptedTurn: false,
      turnInFlight: false,
      pendingElicitations: 0,
      idleTimer: null,
      bridge: { current: null },
      onEvent: { current: null },
    };
    const entryOnEvent = (event: SessionUpdateEvent): void => {
      this.bill(entry, event);
      this.observeTitleEvent(entry.sessionID, event);
      this.captureReplay(entry, event);
      this.noteProfileSwitch(entry, event);
      this.noteAcceptance(entry, event);
      if (entry.onEvent.current === null) {
        // Idle update (e.g. a late usage snapshot): only the baseline moves.
        if (!entry.recovering) entry.tracker.observe(event);
      } else {
        entry.onEvent.current(event);
      }
    };
    const entryPermission: PermissionHandler = (request) =>
      entry.bridge.current?.(request) ?? Promise.resolve({ kind: "deny" as const });
    const runElicitation = async (request: unknown): Promise<unknown> => {
      entry.pendingElicitations += 1;
      if (entry.idleTimer !== null) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      try {
        if (this.deps.elicitation !== undefined) {
          return await this.deps.elicitation(request, {
            sessionID: entry.sessionID,
            signal: entry.turnSignal ?? new AbortController().signal,
          });
        }
        return { action: "decline" as const };
      } finally {
        entry.pendingElicitations -= 1;
        if (
          entry.pendingElicitations === 0 &&
          !this.disposed &&
          this.entries.get(entry.sessionID) === entry &&
          !entry.turnInFlight &&
          entry.activeTurn === undefined &&
          entry.park === undefined
        ) {
          this.touch(entry, entry.sessionID);
        }
      }
    };
    const bridgeServers = this.bridgeServers(input.sessionID);
    let agent: VibeAgent;
    let adoptedSpare = false;
    let waitedForWarm = false;
    let warmLostRace = false;
    const warmWaitStart = perf === undefined ? 0 : performance.now();
    if (this.spare === undefined && this.spareWarming) {
      const waitOutcome = await this.awaitMatchingSpareWarm(input.cwd, input.signal);
      if (waitOutcome === "waited") {
        waitedForWarm = true;
        if (perf !== undefined) perf.childSpawnInitMs += performance.now() - warmWaitStart;
      } else if (waitOutcome === "lost_race") {
        warmLostRace = true;
      }
    }
    const spare = this.spare;
    const spareAliveNow =
      spare !== undefined && this.sameCwd(spare.cwd, input.cwd)
        ? this.spareAlive(spare.agent)
        : false;
    if (perf !== undefined) {
      if (spare !== undefined && this.sameCwd(spare.cwd, input.cwd)) {
        if (spareAliveNow) {
          perf.spareState = waitedForWarm ? "adopted_warming" : "adopted_ready";
        } else {
          perf.spareState = waitedForWarm ? "warming_failed" : "cold_dead_spare";
        }
      } else if (waitedForWarm) {
        perf.spareState = "warming_failed";
      } else if (warmLostRace) {
        perf.spareState = "warming_lost_race";
      } else if (spare !== undefined) {
        perf.spareState = "cold_cwd_mismatch";
      } else if (this.deps.prestart === false) {
        perf.spareState = "prestart_disabled";
      } else if (this.spareWarming) {
        perf.spareState =
          this.spareWarmCwd !== undefined && this.sameCwd(this.spareWarmCwd, input.cwd)
            ? "warming_bypassed_match"
            : "warming_bypassed_mismatch";
      } else {
        perf.spareState = "cold_no_spare";
      }
    }
    if (
      spare !== undefined &&
      this.sameCwd(spare.cwd, input.cwd) &&
      spareAliveNow
    ) {
      adoptedSpare = true;
      // Adopt the prestart spare (R17): rewire its holder to this entry,
      // then warm the next one behind the adoption.
      this.spare = undefined;
      if (spare.timer !== null) clearTimeout(spare.timer);
      spare.holder.onEvent = entryOnEvent;
      spare.holder.permission = entryPermission;
      spare.holder.elicitation = (request: unknown) => runElicitation(request);
      agent = spare.agent;
      entry.untrack = spare.untrack;
      if (perf !== undefined && this.deps.prestart !== false && !this.spareWarming && !this.disposed) {
        perf.replacementSpareTriggered = true;
      }
      this.warmSpare(input.cwd);
    } else {
      if (spare !== undefined && this.sameCwd(spare.cwd, input.cwd)) {
        await this.disposeSpare(spare);
      }
      const spawnStart = perf === undefined ? 0 : performance.now();
      agent = await createAgent({
        projectDir: input.cwd,
        // No client fs/terminal in plugin mode (see language-model.ts).
        // Elicitation is advertised only when the host form surface was
        // proven and wired by the plugin entry (R14 capability gating).
        handlers: {
          fs: false,
          terminal: false,
          ...(this.deps.elicitation === undefined
            ? {}
            : {
                elicitationCreate: (request: unknown) => runElicitation(request) as never,
              }),
        },
        permissionHandler: entryPermission,
        onEvent: entryOnEvent,
        ...(this.deps.env === undefined ? {} : { env: this.deps.env }),
        ...(this.deps.executablePath === undefined ? {} : { executablePath: this.deps.executablePath }),
        ...(this.deps.agentArgs === undefined ? {} : { args: [...this.deps.agentArgs] }),
        ...(this.startedConfig() === undefined ? {} : { config: this.startedConfig() }),
      });
      if (perf !== undefined) perf.childSpawnInitMs += performance.now() - spawnStart;
      entry.untrack = this.deps.trackAgent?.(agent) ?? null;
      if (
        perf !== undefined &&
        this.deps.prestart !== false &&
        !this.disposed &&
        ((this.spare !== undefined && !this.sameCwd(this.spare.cwd, input.cwd)) ||
          (this.spare === undefined && !this.spareWarming))
      ) {
        perf.replacementSpareTriggered = true;
      }
      this.followSpare(input.cwd);
    }
    if (this.disposed) {
      // disposeAll raced agent creation before an entry existed; release the
      // orphaned agent ourselves and retain no map state.
      entry.untrack?.();
      try {
        await agent.dispose();
      } catch {
        // Bounded teardown; the registry owns no entry for this agent.
      }
      throw new Error("vibe-agent: the session registry is disposed");
    }
    entry.agent = agent;
    // N10: `_session/retrying` arrives as an unknown notification (not a
    // session/update), so it needs its own subscription on the client.
    agent.client.onUnknownNotification?.((event) => {
      if (event.method === "_session/retrying") this.noteRetrying(entry, event.params);
    });
    this.entries.set(input.sessionID, entry);

    const retired = existing?.kind === "retired" ? existing : null;
    const needsLoad =
      retired !== null &&
      retired.vibeSessionId.length > 0 &&
      (retired.inflight !== undefined || (!plan.seed && !plan.restart));
    let opened = false;
    let triedLoad = false;
    if (needsLoad && retired !== null) {
      triedLoad = true;
      entry.replayTexts = [];
      let loaded: Awaited<ReturnType<VibeAgent["session"]["load"]>> | undefined;
      let loadError: unknown;
      const loadStart = perf === undefined ? 0 : performance.now();
      try {
        loaded = await agent.session.load(retired.vibeSessionId, {
          mcpServers: [...bridgeServers],
        });
      } catch (error) {
        loadError = error;
      }
      if (perf !== undefined) perf.sessionOpenMs += performance.now() - loadStart;
      const replay = entry.replayTexts;
      entry.replayTexts = null;
      if (this.disposed) {
        entry.replayIds = [];
        throw new Error("vibe-agent: the session registry is disposed");
      }
      let journalIdsFilled = false;
      if (loaded !== undefined && entry.replayIds.length > 0) {
        entry.journal.forEach((item, index) => {
          if (item.id === undefined && entry.replayIds[index] !== undefined) {
            item.id = entry.replayIds[index];
            journalIdsFilled = true;
          }
        });
      }
      entry.replayIds = [];
      if (journalIdsFilled && !this.disposed) {
        await this.persistEntry(entry).catch(() => undefined);
      }
      if (loaded === undefined) {
        if (retired.inflight !== undefined) {
          onReason?.("refused_unproven", true);
          await this.refuseUnproven(entry, loadError);
        } else {
          onReason?.("rebuilt_load_failed", true);
          this.deps.onNotice?.(
            "warning",
            `vibe-agent: could not reopen Vibe session ${retired.vibeSessionId} with session/load${
              loadError === undefined ? "" : ` (${errorText(loadError)})`
            }; starting a new Vibe session seeded with the OpenCode history.`,
          );
        }
        // Without an inflight marker a failed resume re-seeds (below).
      } else {
        entry.vibeSessionId = loaded.sessionId;
        entry.workspaceTrust = loaded.workspaceTrust;
        opened = true;
        if (perf !== undefined) perf.sessionOpenKind = "load";
        if (retired.inflight !== undefined) {
          this.confirmInflight(entry, retired.inflight, replay ?? []);
          if (entry.stale) {
            onReason?.("refused_unproven", true);
            await this.refuseUnproven(entry, undefined);
          }
        }
        onReason?.("resumed_loaded");
      }
    }
    if (!opened) {
      onReason?.(adoptedSpare ? "adopted_prewarm" : "created_initial");
      const createStart = perf === undefined ? 0 : performance.now();
      const created = await agent.createSession({
        mcpServers: [...bridgeServers],
      });
      if (perf !== undefined) {
        perf.sessionOpenMs += performance.now() - createStart;
        perf.sessionOpenKind = triedLoad ? "load_then_create" : "create";
      }
      if (this.disposed) {
        throw new Error("vibe-agent: the session registry is disposed");
      }
      entry.vibeSessionId = created.sessionId;
      entry.workspaceTrust = created.workspaceTrust;
      // A fresh session needs a seed this turn, even if the plan expected
      // incremental delivery onto a resumed session (load failed above).
      entry.deliveredFingerprints = [];
      entry.deliveredImages = [];
      entry.messages = 0;
      entry.journal = [];
      entry.pendingForkCut = undefined;
      entry.pendingRevertCut = undefined;
      entry.behind = [];
      entry.mirroredHash = undefined;
      entry.inflight = undefined;
      entry.seedPending = true;
      // A fresh session's cumulative counters start at the known zero.
      entry.tracker = new UsageTracker({ input: 0, cached: 0, output: 0 });
      entry.spend = { ...NOTHING };
    }
    entry.modelId = "";
    this.resetThinkingState(entry);
    if (entry.pendingForkCut !== undefined) {
      const cut = entry.pendingForkCut;
      entry.pendingForkCut = undefined;
      await this.applyForkLive(entry, cut);
      const current = this.entries.get(input.sessionID);
      if (current?.kind === "live") entry = current;
    } else if (entry.pendingRevertCut !== undefined) {
      const cut = entry.pendingRevertCut;
      entry.pendingRevertCut = undefined;
      await this.applyRevertLive(entry, cut);
      const current = this.entries.get(input.sessionID);
      if (current?.kind === "live") entry = current;
    }
    this.touch(entry, input.sessionID);
    return entry;
  }

  /** Captures user_message_chunk texts while a session/load replay runs. */
  private captureReplay(entry: LiveEntry, event: SessionUpdateEvent): void {
    if (entry.replayTexts === null) return;
    const update = event.update as unknown as Record<string, unknown>;
    if (update["sessionUpdate"] !== "user_message_chunk") return;
    const content = update["content"] as { readonly type?: unknown; readonly text?: unknown } | undefined;
    if (content?.type !== "text" || typeof content.text !== "string") return;
    const messageId = typeof update["messageId"] === "string" ? update["messageId"] : undefined;
    entry.replayTexts.push(content.text);
    if (messageId !== undefined) entry.replayIds.push(messageId);
  }

  /**
   * Settles an inflight marker against a load replay. Proven only when the
   * replay holds exactly one user message more than the marker started
   * from and its last text is the delivered prompt's tail. Anything else
   * keeps the refusal: absence in a trimmed replay is not proof, and a
   * resent prompt could execute twice.
   */
  private confirmInflight(
    entry: LiveEntry,
    inflight: InflightRecord,
    replay: readonly string[],
  ): void {
    const expected = inflight.messagesBefore + 1;
    const last = replay[replay.length - 1] ?? "";
    // Positive evidence only (D1): every string ends with "", so an empty
    // side never proves delivery.
    const tailMatches =
      inflight.lastText.length > 0 &&
      last.length > 0 &&
      (last.endsWith(inflight.lastText) || inflight.lastText.endsWith(last));
    if (replay.length !== expected || !tailMatches) {
      entry.stale = true;
      entry.inflight = inflight;
      return;
    }
    this.journalDelivery(entry, inflight.deliveredFingerprints, inflight.seed === true);
    entry.deliveredFingerprints = [...inflight.deliveredFingerprints];
    entry.messages = expected;
    entry.inflight = undefined;
  }

  private async refuseUnproven(entry: LiveEntry, cause: unknown): Promise<never> {
    entry.stale = true;
    const retired = this.toRetired(entry, { keepInflight: true });
    retired.stale = true;
    if (!this.disposed) this.entries.set(entry.sessionID, retired);
    await this.disposeLive(entry).catch(() => undefined);
    if (!this.disposed) await this.persistAll().catch(() => undefined);
    throw refusalError(
      `vibe-agent: the previous turn's outcome could not be proven${
        cause === undefined ? "" : ` (${errorText(cause)})`
      }; refusing to risk a duplicate execution. Start a new OpenCode session to continue.`,
    );
  }

  /**
   * Billing gate (R12): eligibility is established before the first prompt
   * of a session, after every effective model change, and again when the
   * re-read after the last turn failed, from the two allowlisted ACP
   * extension reads only. Failures refuse before dispatch; the raw
   * responses are never logged, persisted or forwarded.
   */
  private async allowanceGate(live: LiveEntry, perf?: TurnPerfState): Promise<void> {
    if (this.deps.readIdentity === undefined || this.deps.readAccount === undefined) return;
    const gateStart = perf === undefined ? 0 : performance.now();
    try {
      // The last turn's spend may still be unread; judge on the newest figure.
      await live.balanceRefresh;
      if (live.checkedModel !== live.modelId || live.balance === undefined) {
        if (perf !== undefined) perf.allowanceCheckCount += 1;
        live.balance = await readBalance(
          { readIdentity: this.deps.readIdentity, readAccount: this.deps.readAccount },
          live.agent,
          live.vibeSessionId,
        );
        live.checkedModel = live.modelId;
      }
      if (spentPeriod(live.balance) !== undefined && this.deps.allowPayg !== true) {
        // A reset time in the past means the period rolled over: re-read once
        // and judge on the fresh figure; a failed re-read keeps the refusal.
        if (allowanceResetPassed(live.balance)) {
          try {
            if (perf !== undefined) perf.allowanceCheckCount += 1;
            const account = await this.deps.readAccount(live.agent, live.vibeSessionId);
            const identity = await this.deps.readIdentity(live.agent, live.vibeSessionId);
            live.balance = decideAllowance(identity, account);
            live.checkedModel = live.modelId;
          } catch {
            // Keep the old reading; the refusal below stands.
          }
        }
        // Inside the !== true branch above, PAYG is not enabled.
        const refusal = allowanceRefusal(live.balance, false);
        if (refusal !== null) throw new Error(refusal);
      }
      if (allowanceUnknown(live.balance) && live.allowanceUnknownNoticed !== true) {
        live.allowanceUnknownNoticed = true;
        this.deps.onNotice?.("warning", ALLOWANCE_UNKNOWN_NOTICE);
      }
    } finally {
      if (perf !== undefined) perf.allowanceCheckMs += performance.now() - gateStart;
    }
  }

  /** Starts the post-turn account re-read the next gate waits for. */
  private refreshBalance(live: LiveEntry): void {
    const refresh = this.followAccount(live).finally(() => {
      if (live.balanceRefresh === refresh) live.balanceRefresh = undefined;
    });
    live.balanceRefresh = refresh;
  }

  /** Post-turn account re-read: notices a spent allowance once per period. */
  private async followAccount(live: LiveEntry): Promise<void> {
    if (this.deps.readAccount === undefined || this.deps.readIdentity === undefined) return;
    try {
      const [identity, account] = await Promise.all([
        this.deps.readIdentity(live.agent, live.vibeSessionId),
        this.deps.readAccount(live.agent, live.vibeSessionId),
      ]);
      const balance = decideAllowance(identity, account);
      live.balance = balance;
      const spent = spentPeriod(balance);
      if (spent !== undefined && balance.payg === true) {
        const period = `${spent.label}:${spent.reset ?? "generation"}`;
        if (live.spentNoticedFor !== period) {
          live.spentNoticedFor = period;
          this.deps.onNotice?.(
            "warning",
            `Vibe allowance spent; turns now draw on PAYG top-up credit${
              spent.reset === undefined ? "" : ` (resets ${spent.reset})`
            }.`,
          );
        }
      }
    } catch {
      // The old figure misses the last turn's spend: drop it, so the next
      // gate reads a new one and refuses the turn if that fails too.
      live.balance = undefined;
    }
  }

  /** Asks Vibe to compact its session to mirror a host checkpoint. */
  private async mirror(live: LiveEntry, signal: AbortSignal | undefined): Promise<void> {
    try {
      await live.agent.runTask(COMPACT_COMMAND, {
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      // A refused mirror costs the mirror, not the turn. It is not tried again
      // for this checkpoint, because every attempt may be billed.
      if (!isSignalAborted(signal)) {
        this.deps.onNotice?.(
          "warning",
          `Vibe could not compact its session after OpenCode compacted the conversation, so the turn continues on Vibe's longer context (${errorText(error).replace(/\s+/g, " ").slice(0, 200)}).`,
        );
      }
    }
    this.refreshBalance(live);
  }

  private stateOf(entry: Entry | undefined): DeliveryState {
    if (entry === undefined) return { deliveredFingerprints: [], behind: [] };
    return {
      deliveredFingerprints: entry.deliveredFingerprints,
      behind: entry.behind,
      ...(entry.mirroredHash === undefined ? {} : { mirroredHash: entry.mirroredHash }),
      unplaced: entry.unplaced ?? false,
    };
  }

  private toRetired(entry: LiveEntry, opts?: { keepInflight?: boolean }): RetiredEntry {
    return {
      kind: "retired",
      vibeSessionId: entry.vibeSessionId,
      ...(entry.workspaceTrust === undefined ? {} : { workspaceTrust: entry.workspaceTrust }),
      cwd: entry.cwd,
      modelId: entry.modelId,
      thinking: entry.thinking,
      deliveredFingerprints: entry.deliveredFingerprints,
      deliveredImages: entry.deliveredImages,
      messages: entry.messages,
      behind: entry.behind,
      ...(entry.mirroredHash === undefined ? {} : { mirroredHash: entry.mirroredHash }),
      ...(entry.unplaced ? { unplaced: true } : {}),
      ...(entry.tracker.currentBaseline === undefined
        ? {}
        : { baseline: entry.tracker.currentBaseline }),
      spend: entry.spend,
      journal: entry.journal.map((item) => ({ ...item })),
      foreign: [...entry.foreign],
      pendingWakes: [...entry.pendingWakes],
      committedWakes: [...entry.committedWakes],
      ...(entry.pendingForkCut === undefined ? {} : { pendingForkCut: entry.pendingForkCut }),
      ...(entry.pendingRevertCut === undefined
        ? {}
        : { pendingRevertCut: entry.pendingRevertCut }),
      ...(opts?.keepInflight === true && entry.inflight !== undefined
        ? { inflight: entry.inflight }
        : {}),
      ...(entry.stale ? { stale: true } : {}),
    };
  }

  private toRow(entry: Entry, sessionID: string): SessionRow {
    return {
      v: 1,
      sessionID,
      vibeSessionId: entry.vibeSessionId,
      ...(entry.workspaceTrust === undefined ? {} : { workspaceTrust: entry.workspaceTrust }),
      cwd: entry.cwd,
      modelId: entry.modelId,
      thinking: entry.thinking,
      deliveredFingerprints: entry.deliveredFingerprints,
      deliveredImages: entry.deliveredImages,
      messages: entry.messages,
      ...(entry.kind === "live"
        ? entry.tracker.currentBaseline === undefined
          ? {}
          : { baseline: entry.tracker.currentBaseline }
        : entry.baseline === undefined
          ? {}
          : { baseline: entry.baseline }),
      ...(entry.spend === undefined ? {} : { spend: entry.spend }),
      ...(this.titles.get(sessionID) === undefined ? {} : { title: this.titles.get(sessionID) }),
      ...(this.claimedTitles.get(sessionID) === undefined
        ? {}
        : { claimedTitle: this.claimedTitles.get(sessionID) }),
      journal: (entry.journal ?? []).map((item) => ({ ...item })),
      foreign: [...(entry.foreign ?? [])],
      pendingWakes: [...(entry.pendingWakes ?? [])],
      committedWakes: [...(entry.committedWakes ?? [])],
      ...(entry.inflight === undefined ? {} : { inflight: entry.inflight }),
      ...(entry.stale === true ? { stale: true } : {}),
      ...(entry.pendingForkCut === undefined
        ? {}
        : { pendingForkCut: entry.pendingForkCut }),
      ...(entry.pendingRevertCut === undefined
        ? {}
        : { pendingRevertCut: entry.pendingRevertCut }),
    };
  }

  private async persistEntry(entry: LiveEntry): Promise<void> {
    if (this.disposed) return;
    this.entries.set(entry.sessionID, entry);
    // Evict first so this same write carries the overflow removals (B3).
    const evicted = this.evictOverflow();
    await this.persistAll();
    if (evicted) this.sweepAttachments();
  }

  private async persistAfterSettle(live: LiveEntry): Promise<void> {
    try {
      await this.persistEntry(live);
    } catch {
      if (this.disposed) return;
      // The turn answered, but its delivery could not be recorded: refuse
      // the session from here rather than risk a replay next turn.
      live.stale = true;
      const retired = this.toRetired(live);
      retired.stale = true;
      if (this.disposed) return;
      this.entries.set(live.sessionID, retired);
      try {
        await this.persistAll();
      } catch {
        // Even removal failed; the in-memory stale flag still refuses.
      }
    }
  }

  /**
   * Saves only the rows that changed since this process last loaded or saved
   * them, so an unchanged snapshot never overwrites a peer's newer row (B4).
   */
  private async persistAll(): Promise<void> {
    const updatedAt = Date.now();
    const rows: SessionRow[] = [];
    const contents = new Map<string, string>();
    for (const [sessionID, entry] of this.entries) {
      if (entry.vibeSessionId.length === 0) continue;
      const row = this.toRow(entry, sessionID);
      const content = JSON.stringify(row);
      if (this.persisted.get(sessionID)?.content === content) continue;
      contents.set(sessionID, content);
      rows.push({ ...row, updatedAt });
    }
    const deleted = [...this.deletedIDs];
    const evicted = [...this.evicted].map(([sessionID, seen]) => ({
      sessionID,
      updatedAt: seen,
    }));
    if (rows.length === 0 && deleted.length === 0 && evicted.length === 0) return;
    await this.store.save(rows, deleted, evicted);
    for (const [sessionID, content] of contents) {
      this.persisted.set(sessionID, { content, updatedAt });
    }
    for (const id of deleted) this.deletedIDs.delete(id);
    for (const { sessionID } of evicted) this.evicted.delete(sessionID);
  }

  /**
   * Loads stored rows once. A store that exists but cannot be read fails the
   * caller, and is retried next time, instead of reading as empty (B4).
   */
  private ensureLoaded(): Promise<void> {
    this.loading ??= this.loadRows().catch((error: unknown) => {
      this.loading = undefined;
      const message = `vibe-agent: the session store could not be read (${errorText(error)})`;
      this.deps.onNotice?.("error", message);
      throw new Error(`${message}; nothing was sent.`);
    });
    return this.loading;
  }

  private async loadRows(): Promise<void> {
    const rows = await this.store.load();
    for (const row of rows) {
      if (this.entries.has(row.sessionID)) continue;
      const entry: RetiredEntry = {
        kind: "retired",
        vibeSessionId: row.vibeSessionId,
        ...(row.workspaceTrust === undefined ? {} : { workspaceTrust: row.workspaceTrust }),
        cwd: row.cwd,
        modelId: row.modelId,
        thinking: row.thinking,
        deliveredFingerprints: [...row.deliveredFingerprints],
        deliveredImages: row.deliveredImages.map((refs) => [...refs]),
        messages: row.messages,
        behind: [],
        ...(row.baseline === undefined ? {} : { baseline: row.baseline }),
        ...(row.spend === undefined ? {} : { spend: row.spend }),
        ...(row.inflight === undefined ? {} : { inflight: row.inflight }),
        ...(row.stale === true ? { stale: true } : {}),
        ...(row.journal === undefined ? {} : { journal: row.journal.map((j) => ({ ...j })) }),
        ...(row.foreign === undefined ? {} : { foreign: [...row.foreign] }),
        ...(row.pendingWakes === undefined ? {} : { pendingWakes: [...row.pendingWakes] }),
        ...(row.committedWakes === undefined ? {} : { committedWakes: [...row.committedWakes] }),
        ...(row.pendingForkCut === undefined ? {} : { pendingForkCut: row.pendingForkCut }),
        ...(row.pendingRevertCut === undefined
          ? {}
          : { pendingRevertCut: row.pendingRevertCut }),
      };
      this.entries.set(row.sessionID, entry);
      if (row.title !== undefined) this.titles.set(row.sessionID, row.title);
      if (row.claimedTitle !== undefined) this.claimedTitles.set(row.sessionID, row.claimedTitle);
      this.persisted.set(row.sessionID, {
        content: JSON.stringify(this.toRow(entry, row.sessionID)),
        updatedAt: row.updatedAt ?? 0,
      });
    }
    this.sweepAttachments();
  }

  private sweepAttachments(): void {
    const store = this.deps.attachments;
    if (store === undefined) return;
    const keep = new Set<string>();
    const collect = (rows: readonly SessionRow[]): void => {
      for (const row of rows) {
        for (const refs of row.deliveredImages) {
          for (const ref of refs) keep.add(ref.sha256);
        }
        for (const ref of row.inflight?.imageRefs ?? []) keep.add(ref.sha256);
      }
    };
    const run = (diskRows: readonly SessionRow[]): void => {
      for (const entry of this.entries.values()) {
        for (const refs of entry.deliveredImages) {
          for (const ref of refs) keep.add(ref.sha256);
        }
        for (const ref of entry.inflight?.imageRefs ?? []) keep.add(ref.sha256);
      }
      collect(diskRows);
      try {
        store.sweep(keep);
      } catch {
        // Best effort: the next load/dispose sweeps again.
      }
    };
    try {
      const loaded = this.store.load();
      if (loaded instanceof Promise) {
        void loaded.then(run).catch(() => undefined);
      } else {
        run(loaded);
      }
    } catch {
      // An unreadable store may reference payloads this process cannot see:
      // skip rather than delete them. The next sweep retries.
    }
  }

  private touch(entry: LiveEntry, sessionID: string): void {
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    const timeoutMs = this.deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    entry.idleTimer = null;
    if (!(timeoutMs > 0) || this.disposed) return;
    entry.idleTimer = setTimeout(() => {
      void this.retire(sessionID);
    }, timeoutMs);
    entry.idleTimer.unref?.();
    if (this.evictOverflow()) {
      void this.persistAll().catch(() => undefined);
      this.sweepAttachments();
    }
  }

  private async retire(sessionID: string): Promise<void> {
    if (this.disposed) return;
    const entry = this.entries.get(sessionID);
    if (entry?.kind !== "live") return;
    if (
      entry.turnInFlight ||
      entry.activeTurn !== undefined ||
      entry.park !== undefined ||
      entry.pendingElicitations > 0 ||
      this.locks.has(sessionID)
    ) {
      // Never dispose a session mid-turn, with a queued turn, a bridged
      // call or a pending question: re-arm and revisit later.
      this.touch(entry, sessionID);
      return;
    }
    // An unverified inflight marker survives retirement: it is the only
    // evidence that can settle the interrupted delivery on resume.
    this.entries.set(sessionID, this.toRetired(entry, { keepInflight: true }));
    await this.disposeLive(entry);
    await this.persistAll().catch(() => undefined);
  }

  /**
   * Drops the least recently saved retired entries beyond `maxEntries` and
   * queues their removal for the next save. Unproven or queued sessions stay.
   * Returns true when something was evicted.
   */
  private evictOverflow(): boolean {
    const max = this.deps.maxEntries ?? DEFAULT_MAX_ENTRIES;
    if (this.entries.size <= max) return false;
    const victims = [...this.entries]
      .filter(
        ([id, entry]) =>
          entry.kind === "retired" &&
          entry.stale !== true &&
          entry.inflight === undefined &&
          !this.locks.has(id),
      )
      .map(([id]) => ({ id, updatedAt: this.persisted.get(id)?.updatedAt ?? 0 }))
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .slice(0, this.entries.size - max);
    for (const { id, updatedAt } of victims) {
      this.entries.delete(id);
      this.persisted.delete(id);
      this.evicted.set(id, updatedAt);
    }
    return victims.length > 0;
  }

  private async disposeLive(entry: LiveEntry): Promise<void> {
    this.failPark(entry, "vibe-agent: the session ended before the bridged call was answered, so it was abandoned and nothing may have run.");
    if (entry.idleTimer !== null) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.bridge.current = null;
    entry.onEvent.current = null;
    try {
      await entry.agent.dispose();
    } catch {
      // Bounded facade teardown; nothing else can be done here.
    }
    entry.untrack?.();
  }
}
