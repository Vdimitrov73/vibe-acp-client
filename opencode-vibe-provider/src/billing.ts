/**
 * Account allowance gate (Phase 2, R12), adapted from PVLPM/opencode-vibe-agent
 * `src/acp/sessions.ts` allowance logic (MIT License; see NOTICE).
 *
 * The ONLY account reads in this provider are the two read-only ACP
 * extension methods `_identity/read` and `_account/read` (see the mandate
 * exception in AGENTS.md and the audit allowlist in
 * scripts/audit-mandate.mjs). They return account metadata - identity id,
 * subscription plan, budget view - never credential material, and the raw
 * answers are never logged, persisted or forwarded: only the derived
 * `Balance` (usage shares, reset times, PAYG flag) is kept, in memory.
 *
 * Fail closed: anything missing, malformed or unknown (account not ready,
 * plan not the subscription chat plan, organisation-managed Team plan,
 * non-Vibe API key scope, unreadable budget view, non-boolean PAYG
 * setting) refuses the turn before any prompt is sent. The one exception is
 * a missing usage percentage: the turn runs, with a warning.
 */

import type { VibeAgent } from "vibe-acp-client/vibe";

/**
 * The only two account reads in the provider (see header). Wired by the
 * plugin entry as the registry's `readIdentity`/`readAccount` deps; the
 * audit restricts these literals to this file.
 */
export function accountReaders(): {
  readonly readIdentity: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  readonly readAccount: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
} {
  // Both extensions take a SessionIdRequest: live vibe-acp rejects a
  // missing sessionId (found in D4 live verification, 2026-12-12).
  return {
    readIdentity: (agent, sessionID) =>
      agent.client.request("_identity/read", { sessionId: sessionID }),
    readAccount: (agent, sessionID) =>
      agent.client.request("_account/read", { sessionId: sessionID }),
  };
}

/** A shorter window inside the month, such as the week (`budget.windows`). */
export interface BalanceWindow {
  readonly name: string;
  /** Percent of the window spent; absent when Vibe sent no readable figure. */
  readonly usage?: number;
  /** When the window resets, in epoch milliseconds. */
  readonly resetsAtMs?: number;
}

export interface Balance {
  /** `budget.usagePercentage`: percent of the monthly allowance spent. */
  readonly usage?: number;
  /** `budget.resetAt` as `YYYY-MM-DD`: the day the month resets. */
  readonly reset?: string;
  readonly windows?: readonly BalanceWindow[];
  /** `budget.paygEnabled`: past-allowance usage bills to the top-up credit. */
  readonly payg: boolean;
}

const SUBSCRIPTION_PLAN = "chat";
const VIBE_KEY_SCOPE = "vibe";
const ORGANISATION_PLAN_TITLE = "Team";
const FULL_PERCENT = 100;
const MAX_WINDOWS = 8;
const MAX_REFUSAL_CHARS = 500;
/** Vibe shares this code between rate limits and spent allowances. */
const RATE_LIMITED_CODE = -31001;
const GENERIC_EXHAUSTED = /out of vibe allowance/i;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function percentOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function instantOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  // Vibe reads a time without an offset as UTC; Date.parse would use local time.
  const unzoned = value.includes("T") && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  const ms = Date.parse(unzoned ? `${value}Z` : value);
  return Number.isNaN(ms) ? undefined : ms;
}

function windowsOf(value: unknown): BalanceWindow[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_WINDOWS).map((item: unknown) => {
    const window = record(item) ?? {};
    const name = window["name"];
    const usage = percentOf(window["usagePercentage"]);
    const resetsAtMs = instantOf(window["resetsAt"]);
    return {
      name: typeof name === "string" ? name : "",
      ...(usage === undefined ? {} : { usage }),
      ...(resetsAtMs === undefined ? {} : { resetsAtMs }),
    };
  });
}

export class AllowanceRefusedError extends Error {
  override readonly name = "AllowanceRefusedError";
}

/** Identity answer must carry an account id; nothing else is read from it. */
export function requireIdentity(identity: unknown): void {
  const id = record(identity)?.["id"];
  if (typeof id !== "string" || id.length === 0) {
    throw new AllowanceRefusedError(
      "vibe-agent: Vibe's identity answer carries no identity, so the request is refused before any inference.",
    );
  }
}

/**
 * Decodes an account answer into the minimum necessary balance, or refuses.
 * `paygEnabled` must be a literal boolean: it is the one answer that says
 * which allowance the next turn draws on.
 */
export function decideAllowance(identity: unknown, account: unknown): Balance {
  requireIdentity(identity);
  const acct = record(account) ?? {};
  if (acct["status"] !== "ready") {
    const status = acct["status"];
    throw new AllowanceRefusedError(
      `vibe-agent: Vibe reports the account status ${typeof status === "string" ? `\`${status}\`` : "as unknown"} for the selected model, so the request is refused before any inference. Sign in with \`vibe --setup\` and retry.`,
    );
  }
  const plan = record(acct["plan"]) ?? {};
  if (plan["kind"] !== SUBSCRIPTION_PLAN) {
    const kind = plan["kind"];
    throw new AllowanceRefusedError(
      `vibe-agent: Vibe reports the plan kind ${typeof kind === "string" ? `\`${kind}\`` : "as missing"}, but only the subscription chat plan on Vibe's official sign-in may run here. Sign in with \`vibe --setup\` on a Vibe subscription account and retry.`,
    );
  }
  if (plan["title"] === ORGANISATION_PLAN_TITLE) {
    throw new AllowanceRefusedError(
      "vibe-agent: Vibe reports the Team plan, an organisation-managed deployment. This provider supports local, non-managed deployments only, so the request is refused.",
    );
  }
  const apiKey = acct["apiKey"];
  if (apiKey !== undefined && apiKey !== null) {
    const scope = record(apiKey)?.["scope"];
    if (scope !== VIBE_KEY_SCOPE) {
      throw new AllowanceRefusedError(
        `vibe-agent: Vibe reports an API key with the scope ${typeof scope === "string" ? `\`${scope}\`` : "missing"}, so the request is refused. Only a Vibe-scoped key or Vibe's own user token may run here.`,
      );
    }
  }
  const budget = record(acct["budget"]);
  if (budget === undefined) {
    throw new AllowanceRefusedError(
      "vibe-agent: Vibe could not read a budget view for this account, so which allowance a turn draws on cannot be established. Check the account at admin.mistral.ai, then retry.",
    );
  }
  const payg = budget["paygEnabled"];
  if (payg !== true && payg !== false) {
    const named = payg === undefined ? "absent" : JSON.stringify(payg);
    throw new AllowanceRefusedError(
      `vibe-agent: Vibe reports no pay-as-you-go setting on this account (budget.paygEnabled is ${named}), so which allowance a turn draws on cannot be established. Set the top-up state in the Mistral dashboard at admin.mistral.ai and retry.`,
    );
  }
  const usage = percentOf(budget["usagePercentage"]);
  const resetRaw = budget["resetAt"];
  const reset =
    typeof resetRaw === "string" && /^\d{4}-\d{2}-\d{2}/.test(resetRaw)
      ? resetRaw.slice(0, 10)
      : undefined;
  const windows = windowsOf(budget["windows"]);
  return {
    ...(usage === undefined ? {} : { usage }),
    ...(reset === undefined ? {} : { reset }),
    ...(windows.length === 0 ? {} : { windows }),
    payg,
  };
}

export interface AccountReaders {
  readonly readIdentity: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
  readonly readAccount: (agent: VibeAgent, sessionID: string) => Promise<unknown>;
}

/** Reads both extensions and derives the balance; throws AllowanceRefusedError. */
export async function readBalance(
  readers: AccountReaders,
  agent: VibeAgent,
  sessionID: string,
): Promise<Balance> {
  const [identity, account] = await Promise.all([
    readers.readIdentity(agent, sessionID),
    readers.readAccount(agent, sessionID),
  ]);
  return decideAllowance(identity, account);
}

/** A spent allowance period, worded for messages. */
export interface SpentPeriod {
  readonly label: string;
  readonly reset?: string;
}

function isSpent(usage: number | undefined): boolean {
  return usage !== undefined && usage >= FULL_PERCENT;
}

/**
 * The spent period a turn would overdraw, or undefined while every reported
 * period has allowance left. The month wins over a shorter window: a weekly
 * reset does not help while the month is spent.
 */
export function spentPeriod(balance: Balance): SpentPeriod | undefined {
  if (isSpent(balance.usage)) {
    return {
      label: "Vibe subscription allowance",
      ...(balance.reset === undefined ? {} : { reset: balance.reset }),
    };
  }
  const window = balance.windows?.find((item) => isSpent(item.usage));
  if (window === undefined) return undefined;
  return {
    label: window.name === "week" ? "weekly Vibe allowance" : "current Vibe allowance window",
    ...(window.resetsAtMs === undefined
      ? {}
      : {
          reset: `${new Date(window.resetsAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC`,
        }),
  };
}

/** Whether Vibe left out a percentage, so a spent allowance could go unseen. */
export function allowanceUnknown(balance: Balance): boolean {
  return (
    balance.usage === undefined ||
    balance.windows?.some((window) => window.usage === undefined) === true
  );
}

export const ALLOWANCE_UNKNOWN_NOTICE =
  "Vibe did not report how much of the allowance is used; turns still run, but this provider cannot tell when they start to draw on pay-as-you-go. Check usage with /usage in the Vibe CLI.";

/**
 * The pre-dispatch refusal for a spent allowance, or null when the turn
 * may run (under quota, usage unknown, or PAYG enabled by the operator).
 */
export function allowanceRefusal(balance: Balance, allowPayg: boolean): string | null {
  const spent = allowPayg ? undefined : spentPeriod(balance);
  if (spent === undefined) return null;
  return (
    `vibe-agent: your ${spent.label} is fully spent${
      spent.reset === undefined ? "" : ` (resets ${spent.reset})`
    }. Enable PAYG in vibe-agent.json (allowPayg: true) or wait for the reset; nothing was sent.`
  );
}

/** Whether the month (UTC calendar day) or a spent window has already reset. */
export function allowanceResetPassed(balance: Balance, now: Date = new Date()): boolean {
  if (balance.reset !== undefined && balance.reset < now.toISOString().slice(0, 10)) return true;
  return (
    balance.windows?.some(
      (window) =>
        isSpent(window.usage) &&
        window.resetsAtMs !== undefined &&
        window.resetsAtMs <= now.getTime(),
    ) === true
  );
}

/**
 * Vibe's usage-limit reply inside a failed prompt. The facade wraps the
 * JSON-RPC error and keeps it as `cause`, so both levels are checked. A plain
 * rate limit shares the code but has no `usage_limit` reason, and stays out.
 */
function usageLimitReply(error: unknown): Record<string, unknown> | undefined {
  return [record(error), record(record(error)?.["cause"])].find(
    (reply) =>
      reply?.["code"] === RATE_LIMITED_CODE &&
      record(reply["data"])?.["reason"] === "usage_limit",
  );
}

/** Whether Vibe refused a turn over the account's allowance. */
export function isAllowanceExhausted(error: unknown): boolean {
  return (
    usageLimitReply(error) !== undefined ||
    GENERIC_EXHAUSTED.test(error instanceof Error ? error.message : String(error))
  );
}

/**
 * The allowance error, translated into what the user can act on. Billing's
 * own sentence is kept when Vibe forwards one: it names what ran out (the
 * week, an admin's spending limit), which the monthly figure cannot.
 */
export function translatedAllowanceError(balance: Balance | undefined, error?: unknown): Error {
  const message = usageLimitReply(error)?.["message"];
  const sentence = typeof message === "string" ? message.replace(/\s+/g, " ").trim() : "";
  if (sentence.length > 0 && !GENERIC_EXHAUSTED.test(sentence)) {
    return new Error(
      `vibe-agent: Vibe refused the turn: ${sentence.slice(0, MAX_REFUSAL_CHARS)}`,
    );
  }
  const reset = (balance === undefined ? undefined : spentPeriod(balance))?.reset ?? balance?.reset;
  return new Error(
    "vibe-agent: the Vibe allowance on this account is used up, so Vibe refused the turn. Turn pay-as-you-go on for Vibe in the Mistral dashboard at admin.mistral.ai to bill the next one to your top-up credit" +
      (reset === undefined ? "." : `, or wait for the reset on ${reset}.`),
  );
}
