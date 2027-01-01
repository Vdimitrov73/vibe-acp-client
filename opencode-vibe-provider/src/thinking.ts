/**
 * Thinking-level selection shared by discovery publishing and live sessions.
 *
 * ACP advertises the levels a particular live session accepts, which can differ
 * from what OpenCode requests. Selection therefore clamps against the live
 * option's advertised levels, preferring an upward move to the next supported
 * level before falling downward. Unknown labels are never guessed.
 */

export const THINKING_RANK = ["off", "low", "medium", "high", "xhigh", "max"] as const;

export interface ThinkingClamp {
  readonly level: string | null;
  readonly clamped: boolean;
}

export type ThinkingResolutionReason =
  | "exact"
  | "clamped"
  | "default"
  | "off"
  | "off-omitted"
  | "empty"
  | "unsupported";

export interface ThinkingResolution extends ThinkingClamp {
  readonly requested: string | null;
  readonly reason: ThinkingResolutionReason;
}

export function thinkingRank(level: string): number | null {
  const rank = (THINKING_RANK as readonly string[]).indexOf(level);
  return rank < 0 ? null : rank;
}

/** Strongest advertised level by canonical rank; unknown-only lists yield null. */
export function strongestThinking(levels: readonly string[]): string | null {
  let best: string | null = null;
  let bestRank = -1;
  for (const level of levels) {
    const rank = thinkingRank(level);
    if (rank !== null && rank > bestRank) {
      bestRank = rank;
      best = level;
    }
  }
  return best;
}

/**
 * Exact match when supported, else the nearest supported level upward first,
 * then downward. A requested label outside the canonical order, or an
 * advertised set with no comparable labels, is not guessed.
 */
export function clampThinking(
  requested: string,
  levels: readonly string[],
): ThinkingClamp {
  if (levels.includes(requested)) return { level: requested, clamped: false };
  const requestedRank = thinkingRank(requested);
  if (requestedRank === null || levels.length === 0) {
    return { level: null, clamped: false };
  }
  let upward: { readonly level: string; readonly rank: number } | null = null;
  let downward: { readonly level: string; readonly rank: number } | null = null;
  for (const level of levels) {
    const rank = thinkingRank(level);
    if (rank === null) continue;
    if (rank > requestedRank && (upward === null || rank < upward.rank)) {
      upward = { level, rank };
    }
    if (rank < requestedRank && (downward === null || rank > downward.rank)) {
      downward = { level, rank };
    }
  }
  if (upward !== null) return { level: upward.level, clamped: true };
  if (downward !== null) return { level: downward.level, clamped: true };
  return { level: null, clamped: false };
}

/**
 * Resolves one turn's requested level (null/undefined means no variant
 * selected) against the live session's advertised levels.
 *
 * - An unset variant pins the effective default when one is known
 *   (`defaultLevel` from the live option, else the strongest advertised).
 * - An explicit "off" is used when advertised; otherwise it maps to no
 *   thinking option rather than clamping to a positive effort.
 * - An unsupported label is clamped through `clampThinking`; unknown labels
 *   and empty advertised sets resolve to no option.
 */
export function resolveThinking(
  requested: string | null | undefined,
  levels: readonly string[],
  defaultLevel?: string,
): ThinkingResolution {
  const wanted = requested ?? null;
  if (wanted === null) {
    if (levels.length === 0) {
      return { level: null, requested: null, clamped: false, reason: "empty" };
    }
    if (defaultLevel !== undefined && levels.includes(defaultLevel)) {
      return {
        level: defaultLevel,
        requested: null,
        clamped: false,
        reason: "default",
      };
    }
    const strongest = strongestThinking(levels);
    return strongest === null
      ? { level: null, requested: null, clamped: false, reason: "unsupported" }
      : { level: strongest, requested: null, clamped: false, reason: "default" };
  }
  if (wanted === "off") {
    return levels.includes("off")
      ? { level: "off", requested: wanted, clamped: false, reason: "off" }
      : { level: null, requested: wanted, clamped: false, reason: "off-omitted" };
  }
  if (levels.length === 0) {
    return { level: null, requested: wanted, clamped: false, reason: "empty" };
  }
  const clamped = clampThinking(wanted, levels);
  if (clamped.level === null) {
    return {
      level: null,
      requested: wanted,
      clamped: false,
      reason: "unsupported",
    };
  }
  return {
    level: clamped.level,
    requested: wanted,
    clamped: clamped.clamped,
    reason: clamped.clamped ? "clamped" : "exact",
  };
}

/** Unconfigured default: the confirmed catalogue default, else strongest. */
export function defaultThinking(
  levels: readonly string[],
  confirmed?: string,
): string | null {
  if (confirmed !== undefined && levels.includes(confirmed)) return confirmed;
  return strongestThinking(levels);
}

/**
 * Published model default from explicit settings plus the probed default.
 * An explicit null means "no thinking setting"; an explicit level is resolved
 * with the same clamp policy as a live turn.
 */
export function selectDefaultThinking(
  levels: readonly string[],
  input: {
    readonly configured?: string | null;
    readonly confirmed?: string;
  },
): string | null {
  if (input.configured === null) return null;
  if (input.configured !== undefined) {
    return resolveThinking(input.configured, levels).level;
  }
  return defaultThinking(levels, input.confirmed);
}
