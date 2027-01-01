/**
 * Per-turn usage reconstruction (Phase 1, R7), adapted from
 * PVLPM/opencode-vibe-agent `src/model/convert.ts` (MIT License; see NOTICE
 * in this package).
 *
 * OpenCode shows context occupancy from one assistant message's token sum
 * and compacts on that same anchor, so `inputTokens` here is the final
 * internal call's prompt (the bracket between two cumulative
 * `usage_update` snapshots, accepted only when it reproduces
 * `usage_update.used`; otherwise a lower bound, `used` minus this turn's
 * output), while `outputTokens` is the turn's accumulated output as a
 * reset-safe delta from a carried baseline. `cacheWrite` is never reported
 * (Vibe publishes no cache-write counter), and an omitted cache-read
 * counter is a known zero (Vibe omits it when zero).
 */

import type { LanguageModelV3Usage } from "@ai-sdk/provider";
import type { PromptResult, SessionUpdateEvent } from "vibe-acp-client/vibe";

/** Cumulative counters Vibe reports for a session. */
export interface Counts {
  readonly input?: number;
  readonly cached?: number;
  readonly output?: number;
}

export const EMPTY_USAGE: LanguageModelV3Usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function counted(...values: Array<readonly [keyof Counts, unknown]>): Counts {
  const counts: Record<string, number> = {};
  for (const [key, value] of values) {
    const parsed = number(value);
    if (parsed !== undefined) counts[key] = parsed;
  }
  return counts as Counts;
}

/** `PromptResponse.usage`: the turn's own delta, not a snapshot. */
export function countsFromReply(usage: PromptResult["usage"]): Counts | undefined {
  if (usage === undefined) return undefined;
  const counts = counted(
    ["input", usage.inputTokens],
    ["output", usage.outputTokens],
  );
  return counts.input === undefined && counts.output === undefined ? undefined : counts;
}

/** A `usage_update` notification's cumulative `_meta` counters. */
export function countsFromUpdate(update: Record<string, unknown>): Counts | undefined {
  const meta =
    typeof update["_meta"] === "object" && update["_meta"] !== null
      ? (update["_meta"] as Record<string, unknown>)
      : {};
  const counts = counted(
    ["input", meta["promptTokens"]],
    ["cached", meta["cachedTokens"]],
    ["output", meta["completionTokens"]],
  );
  return counts.input === undefined && counts.output === undefined ? undefined : counts;
}

/** `usage_update.used`: Vibe's measure of its newest call (input + output). */
export function contextFromUpdate(update: Record<string, unknown>): number | undefined {
  const used = number(update["used"]);
  return used === undefined || used === 0 ? undefined : used;
}

export function sameCounts(left: Counts, right: Counts): boolean {
  return left.input === right.input && left.cached === right.cached && left.output === right.output;
}

/** A fresh snapshot with counters it omits inherited from the previous one. */
export function carryCounters(
  fresh: Counts | undefined,
  previous: Counts | undefined,
): Counts | undefined {
  if (fresh === undefined) return previous;
  if (previous === undefined) return fresh;
  const carried: Record<string, number> = {};
  for (const key of ["input", "cached", "output"] as const) {
    const value = fresh[key] ?? previous[key];
    if (value !== undefined) carried[key] = value;
  }
  return carried as Counts;
}

/** Cumulative increase; a backwards counter is a reset, not a delta. */
function forward(cumulative: number | undefined, previous: number | undefined): number | undefined {
  if (cumulative === undefined || previous === undefined) return undefined;
  return cumulative >= previous ? cumulative - previous : undefined;
}

/** One counter's turn delta; below-baseline means reset, so the whole count is this turn's. */
function delta(cumulative: number | undefined, baseline: number | undefined): number | undefined {
  if (cumulative === undefined || baseline === undefined) return undefined;
  return cumulative >= baseline ? cumulative - baseline : cumulative;
}

function lowerBound(
  cumulative: Counts,
  previous: Counts | undefined,
  context: number | undefined,
  output: number | undefined,
): Counts {
  if (context === undefined || output === undefined) return {};
  const prompt = Math.max(0, context - output);
  const read =
    previous === undefined
      ? 0
      : Math.min(forward(cumulative.cached, previous.cached) ?? 0, prompt);
  return { input: prompt, ...(read > 0 ? { cached: read } : {}) };
}

function finalCall(
  cumulative: Counts,
  previous: Counts,
  context: number | undefined,
): { readonly prompt: number; readonly cached?: number } | undefined {
  if (context === undefined) return undefined;
  const prompt = forward(cumulative.input, previous.input);
  const output = forward(cumulative.output, previous.output);
  if (prompt === undefined || output === undefined || prompt + output !== context) return undefined;
  return { prompt, cached: forward(cumulative.cached, previous.cached) };
}

/** The AI SDK shape for one set of counts (see header for the split rules). */
export function usageOf(counts: Counts): LanguageModelV3Usage {
  const read = counts.cached ?? 0;
  return {
    inputTokens: {
      total: counts.input,
      noCache: counts.input === undefined || read > counts.input ? undefined : counts.input - read,
      cacheRead: counts.cached,
      cacheWrite: undefined,
    },
    outputTokens: { total: counts.output, text: undefined, reasoning: undefined },
  };
}

/**
 * One turn's usage: final call's prompt (bracket or lower bound) beside the
 * turn's accumulated output. Undefined when nothing was measured.
 */
export function lastCallUsage(
  cumulative: Counts | undefined,
  previous: Counts | undefined,
  context: number | undefined,
  baseline: Counts | undefined,
): LanguageModelV3Usage | undefined {
  if (cumulative === undefined) return undefined;
  const output =
    cumulative.output === undefined ? undefined : delta(cumulative.output, baseline?.output);
  const final = previous === undefined ? undefined : finalCall(cumulative, previous, context);
  const counts: Counts = {
    ...(final === undefined
      ? lowerBound(cumulative, previous, context, output)
      : { input: final.prompt, ...(final.cached === undefined ? {} : { cached: final.cached }) }),
    ...(output === undefined ? {} : { output }),
  };
  if (counts.input === undefined && counts.output === undefined) return undefined;
  return usageOf(counts);
}

/** Fills a missing output total from the reply's own measurement. */
export function withOutput(
  base: LanguageModelV3Usage | undefined,
  output: number | undefined,
): LanguageModelV3Usage | undefined {
  if (output === undefined) return base;
  const usage = base ?? EMPTY_USAGE;
  return { ...usage, outputTokens: { ...usage.outputTokens, total: output } };
}

/** Updates that can only follow a prompt Vibe accepted (delivery evidence). */
const ACCEPTANCE = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** Updates that show Vibe already worked on the prompt, not just echoed it. */
const WORK = new Set([...ACCEPTANCE].filter((kind) => kind !== "user_message_chunk"));

interface TurnState {
  before: Counts | undefined;
  cumulative: Counts | undefined;
  context: number | undefined;
  delivered: boolean;
}

/**
 * Carries the cumulative baseline across turns of one Vibe session and
 * brackets each turn's final call. One tracker per Vibe session; an
 * ephemeral call uses a fresh tracker whose baseline is the known zero of
 * a new session.
 */
export class UsageTracker {
  private baseline: Counts | undefined;
  private turn: TurnState | undefined;
  private worked = false;

  constructor(baseline?: Counts) {
    this.baseline = baseline;
  }

  get currentBaseline(): Counts | undefined {
    return this.baseline;
  }

  /** Whether Vibe worked on the newest prompt; still readable after settle. */
  get turnWorked(): boolean {
    return this.worked;
  }

  /** Starts a turn bracketed by the current baseline. */
  beginTurn(): void {
    this.worked = false;
    this.turn = { before: this.baseline, cumulative: undefined, context: undefined, delivered: false };
  }

  /** Feeds one session update; idle usage updates only move the baseline. */
  observe(event: SessionUpdateEvent): void {
    const update = event.update as unknown as Record<string, unknown>;
    const kind = update["sessionUpdate"];
    if (typeof kind === "string" && ACCEPTANCE.has(kind) && this.turn !== undefined) {
      this.turn.delivered = true;
      if (WORK.has(kind)) this.worked = true;
    }
    if (kind !== "usage_update") return;
    const counts = countsFromUpdate(update);
    const used = contextFromUpdate(update);
    if (this.turn === undefined || !this.turn.delivered) {
      this.baseline = carryCounters(counts, this.baseline);
      return;
    }
    const carried = carryCounters(
      counts,
      this.turn.cumulative ?? this.turn.before ?? this.baseline,
    );
    if (
      this.turn.cumulative !== undefined &&
      carried !== undefined &&
      !sameCounts(carried, this.turn.cumulative)
    ) {
      this.turn.before = this.turn.cumulative;
    }
    this.turn.cumulative = carried;
    if (used !== undefined) this.turn.context = used;
  }

  /** Non-destructive usage snapshot for a park hand-off (R15): same math as settle, no baseline advance. */
  snapshot(reply?: PromptResult["usage"]): LanguageModelV3Usage {
    const turn = this.turn;
    const replyCounts = countsFromReply(reply);
    if (turn?.cumulative === undefined) {
      return replyCounts === undefined ? EMPTY_USAGE : usageOf(replyCounts);
    }
    const usage = lastCallUsage(turn.cumulative, turn.before, turn.context, this.baseline);
    return withOutput(usage, replyCounts?.output) ?? EMPTY_USAGE;
  }

  /**
   * Settles the turn: occupancy from the bracket (or lower bound), output
   * delta beside it, reply output filling only a missing total. Advances
   * the baseline so the next turn never re-charges this one. Falls back to
   * the reply's own counters when no snapshot arrived at all.
   */
  settle(reply: PromptResult["usage"]): LanguageModelV3Usage {
    const turn = this.turn;
    this.turn = undefined;
    const replyCounts = countsFromReply(reply);
    if (turn?.cumulative === undefined) {
      // No snapshot: the reply measured this turn's output, so a known
      // baseline advances by exactly that. An unknown baseline stays
      // unknown - charging the session's whole prior output to the next
      // turn would be worse than reporting no output for it.
      if (replyCounts?.output !== undefined && this.baseline?.output !== undefined) {
        this.baseline = {
          ...this.baseline,
          output: this.baseline.output + replyCounts.output,
        };
      }
      return replyCounts === undefined ? EMPTY_USAGE : usageOf(replyCounts);
    }
    const snapshot = lastCallUsage(turn.cumulative, turn.before, turn.context, this.baseline);
    const usage = withOutput(snapshot, replyCounts?.output) ?? EMPTY_USAGE;
    const advanced = carryCounters(turn.cumulative, this.baseline);
    if (advanced !== undefined) {
      const baseline: Record<string, number> = { ...(advanced as Record<string, number>) };
      if (baseline["output"] === undefined && replyCounts?.output !== undefined) {
        baseline["output"] = replyCounts.output;
      } else if (
        turn.cumulative.output === undefined &&
        replyCounts?.output !== undefined &&
        baseline["output"] !== undefined
      ) {
        baseline["output"] = baseline["output"] + replyCounts.output;
      }
      this.baseline = baseline as Counts;
    }
    return usage;
  }
}
