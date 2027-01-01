/**
 * Session spend tracking (Phase 1, R18), adapted from PVLPM/opencode-vibe-agent
 * `src/model/cost.ts` + `src/model/pricing.ts` (MIT License; see NOTICE).
 *
 * OpenCode prices a turn from its model's published cost list, which this
 * provider deliberately never publishes: one Vibe turn makes many internal
 * calls, so a per-token rate would understate several-fold. The figure is
 * therefore kept here instead. Two cumulative readings, in authority
 * order: `usage_update.cost` (Vibe's own USD charge) wins outright; else
 * the counters reconstructed at the Mistral API price read from the host's
 * `mistral` provider record (`readPrices`). Both are cumulative, so both
 * become a total the same way (`advance`): a reading below the last is a
 * restarted meter whose whole value ran since - never a negative charge.
 * A `-vibe-free` model reports the zero it costs; a model with no price
 * and no cost reading reports nothing.
 */

import { countsFromUpdate, type Counts } from "./usage.js";

export interface Price {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
}

export interface Spend {
  readonly usd: number;
  readonly reading: number;
}

export const NOTHING: Spend = { usd: 0, reading: 0 };

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** `usage_update.cost`, decoded strictly: `{amount >= 0, currency: "USD"}`. */
export function costFromUpdate(update: Record<string, unknown>): number | undefined {
  const cost =
    typeof update["cost"] === "object" && update["cost"] !== null
      ? (update["cost"] as Record<string, unknown>)
      : undefined;
  if (cost?.["currency"] !== "USD") return undefined;
  return finiteNonNegative(cost["amount"]);
}

/** USD-per-1M reconstruction from cumulative counts, clamped non-negative. */
export function apiEquiv(counts: Counts, price: Price): number {
  const input = counts.input ?? 0;
  const cached = Math.min(counts.cached ?? 0, input);
  const output = counts.output ?? 0;
  const usd =
    ((input - cached) * price.input + cached * price.cacheRead + output * price.output) / 1e6;
  return Math.max(0, usd);
}

export function isFreeModel(modelId: string): boolean {
  return modelId.endsWith("-vibe-free");
}

/** Folds one cumulative reading into a running total; never goes backwards. */
export function advance(spend: Spend, reading: number | undefined): Spend {
  if (reading === undefined || !Number.isFinite(reading) || reading < 0) return spend;
  if (reading >= spend.reading) {
    return { usd: round6(spend.usd + (reading - spend.reading)), reading };
  }
  return { usd: round6(spend.usd + reading), reading };
}

export function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function costEntry(value: unknown): Price | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if ("tier" in record) return undefined;
  const input = finiteNonNegative(record["input"]);
  const output = finiteNonNegative(record["output"]);
  const cacheRaw =
    typeof record["cache"] === "object" && record["cache"] !== null
      ? (record["cache"] as Record<string, unknown>)["read"]
      : undefined;
  const cacheRead = finiteNonNegative(cacheRaw) ?? 0;
  if (input === undefined || output === undefined) return undefined;
  if (input === 0 && output === 0 && cacheRead === 0) return undefined;
  return { input, output, cacheRead };
}

/**
 * Prices read from the host's `mistral` provider models (already loaded by
 * the host's own models.dev plugin): each model's first cost entry, keyed
 * by exact model id. No alias inference - an invented rate is worse than
 * an absent figure.
 */
export function readPrices(
  mistralModels: ReadonlyMap<string, unknown> | undefined,
): Map<string, Price> {
  const prices = new Map<string, Price>();
  if (mistralModels === undefined) return prices;
  for (const [id, value] of mistralModels) {
    if (typeof value !== "object" || value === null) continue;
    const costs = (value as Record<string, unknown>)["cost"];
    if (!Array.isArray(costs) || costs.length === 0) continue;
    const price = costEntry(costs[0]);
    if (price !== undefined) prices.set(id, price);
  }
  return prices;
}

/**
 * One `usage_update`'s spend reading for a model: Vibe's own charge when
 * it reports one, else the reconstructed equivalent when a price exists.
 */
export function readingFor(
  update: Record<string, unknown>,
  _modelId: string,
  price: Price | undefined,
): number | undefined {
  const own = costFromUpdate(update);
  if (own !== undefined) return own;
  if (price === undefined) return undefined;
  const counts = countsFromUpdate(update);
  return counts === undefined ? undefined : apiEquiv(counts, price);
}
