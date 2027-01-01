import { describe, expect, it } from "vitest";
import {
  allowanceRefusal,
  allowanceResetPassed,
  AllowanceRefusedError,
  allowanceUnknown,
  decideAllowance,
  isAllowanceExhausted,
  translatedAllowanceError,
} from "../../src/billing.js";
import { SessionRegistry, type SessionRegistryDeps } from "../../src/sessions.js";
import { accountReaders } from "../../src/billing.js";
import { makeStubCreateAgent, type StubConfig } from "../helpers/stub-agent.js";

const readyAccount = (over: Record<string, unknown> = {}) => ({
  status: "ready",
  plan: { kind: "chat", title: "Pro" },
  budget: { usagePercentage: 10, resetAt: "2099-01-01T00:00:00Z", paygEnabled: false },
  ...over,
});

describe("accountReaders", () => {
  it("passes the live session id both extensions require (D4 live fix)", async () => {
    const seen: Array<[string, unknown]> = [];
    const agent = {
      client: {
        request: async (method: string, params: unknown) => {
          seen.push([method, params]);
          return {};
        },
      },
    } as never;
    const readers = accountReaders();
    await readers.readIdentity(agent, "vibe-sess-9");
    await readers.readAccount(agent, "vibe-sess-9");
    expect(seen).toEqual([
      ["_identity/read", { sessionId: "vibe-sess-9" }],
      ["_account/read", { sessionId: "vibe-sess-9" }],
    ]);
  });
});

describe("decideAllowance", () => {
  it("accepts a ready subscription chat account and derives the balance", () => {
    expect(decideAllowance({ id: "a1" }, readyAccount())).toEqual({
      usage: 10,
      reset: "2099-01-01",
      payg: false,
    });
  });

  it("fails closed on every unreadable shape", () => {
    expect(() => decideAllowance({}, readyAccount())).toThrow(AllowanceRefusedError);
    expect(() => decideAllowance({ id: "a" }, readyAccount({ status: "unavailable" }))).toThrow(/status/);
    expect(() =>
      decideAllowance({ id: "a" }, readyAccount({ plan: { kind: "api", title: "API" } })),
    ).toThrow(/plan kind/);
    expect(() =>
      decideAllowance({ id: "a" }, readyAccount({ plan: { kind: "chat", title: "Team" } })),
    ).toThrow(/Team/);
    expect(() => decideAllowance({ id: "a" }, readyAccount({ apiKey: { scope: "workspace" } }))).toThrow(
      /scope/,
    );
    expect(() => decideAllowance({ id: "a" }, readyAccount({ budget: undefined }))).toThrow(/budget/);
    expect(() =>
      decideAllowance({ id: "a" }, readyAccount({ budget: { usagePercentage: 1 } })),
    ).toThrow(/paygEnabled is absent/);
    expect(() =>
      decideAllowance(
        { id: "a" },
        readyAccount({ budget: { usagePercentage: 1, paygEnabled: "yes" } }),
      ),
    ).toThrow(/paygEnabled is "yes"/);
  });

  it("refuses an exhausted allowance when allowPayg is false and names the setting and reset date", () => {
    const spent = decideAllowance(
      { id: "a" },
      readyAccount({
        budget: { usagePercentage: 100, resetAt: "2031-07-09T12:00:00Z", paygEnabled: false },
      }),
    );
    const refusal = allowanceRefusal(spent, false);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain("allowPayg");
    expect(refusal).toContain("2031-07-09");
    expect(refusal).toContain("vibe-agent.json");
    expect(allowanceRefusal(spent, true)).toBeNull();
    expect(
      allowanceRefusal({ ...spent, usage: 99 }, false),
    ).toBeNull();
  });

  it("accepts a vibe-scoped api key and computes reset passage in UTC", () => {
    const balance = decideAllowance(
      { id: "a" },
      readyAccount({
        apiKey: { scope: "vibe" },
        budget: { usagePercentage: 100, resetAt: "2020-01-01T00:00:00Z", paygEnabled: true },
      }),
    );
    expect(balance.payg).toBe(true);
    expect(allowanceResetPassed(balance, new Date("2020-01-02"))).toBe(true);
    expect(allowanceResetPassed(balance, new Date("2019-12-31"))).toBe(false);
  });
});

const WEEK_RESET = "2099-01-05T09:00:00+00:00";
const budget = (usage: number, week?: Record<string, unknown>, payg = false) => ({
  usagePercentage: usage,
  resetAt: "2099-01-31T00:00:00Z",
  paygEnabled: payg,
  ...(week === undefined ? {} : { windows: [{ name: "week", ...week }] }),
});
const weekly = (usage: number, week: Record<string, unknown>) =>
  decideAllowance({ id: "a" }, readyAccount({ budget: budget(usage, week) }));

describe("weekly allowance window (A7)", () => {
  it("refuses a spent week while the month still has allowance", () => {
    const balance = weekly(50, { usagePercentage: 100, resetsAt: WEEK_RESET });
    const refusal = allowanceRefusal(balance, false);
    expect(refusal).toContain("weekly Vibe allowance is fully spent (resets 2099-01-05 09:00 UTC)");
    expect(refusal).toContain("nothing was sent");
    expect(allowanceRefusal(balance, true)).toBeNull();
  });

  it("lets a week below 100% run, as Billing still serves 99.6%", () => {
    expect(allowanceRefusal(weekly(50, { usagePercentage: 99.6 }), false)).toBeNull();
  });

  it("names the month when both are spent, because a weekly reset would not help", () => {
    const refusal = allowanceRefusal(
      weekly(100, { usagePercentage: 100, resetsAt: WEEK_RESET }),
      false,
    );
    expect(refusal).toContain("subscription allowance is fully spent (resets 2099-01-31)");
  });

  it("refuses a spent window Vibe may add later, without echoing its name", () => {
    const balance = decideAllowance(
      { id: "a" },
      readyAccount({
        budget: { ...budget(5), windows: [{ name: "odd-name", usagePercentage: 120 }] },
      }),
    );
    expect(allowanceRefusal(balance, false)).toContain("current Vibe allowance window is fully spent.");
    expect(allowanceRefusal(balance, false)).not.toContain("odd-name");
  });

  it("knows when a spent week has reset, and reads a time without an offset as UTC", () => {
    const spent = weekly(50, { usagePercentage: 100, resetsAt: "2026-12-14T09:00:00" });
    expect(allowanceResetPassed(spent, new Date("2026-12-14T08:59:59Z"))).toBe(false);
    expect(allowanceResetPassed(spent, new Date("2026-12-14T09:00:00Z"))).toBe(true);
    const running = weekly(50, { usagePercentage: 40, resetsAt: "2026-12-14T09:00:00Z" });
    expect(allowanceResetPassed(running, new Date("2026-12-20T00:00:00Z"))).toBe(false);
  });

  it("keeps a malformed window from reading as allowance left", () => {
    expect(allowanceUnknown(weekly(50, { usagePercentage: "100" }))).toBe(true);
    expect(allowanceUnknown(weekly(50, { usagePercentage: 10 }))).toBe(false);
  });
});

const BILLING_SENTENCE = "You've used your weekly Vibe budget. It resets on Monday.";
/** A JSON-RPC error as the facade rethrows it: wrapped, with the reply as cause. */
const refused = (message: string, data: Record<string, unknown>, code = -31001) =>
  Object.assign(
    new Error(`session/prompt failed: ${message}`, {
      cause: Object.assign(new Error(message), { code, data }),
    }),
    { code: "protocol" },
  );
const weeklyRefusal = () =>
  refused(BILLING_SENTENCE, { provider: "mistral", reason: "usage_limit" });
const rateLimit = () => refused("Rate limit exceeded.", { provider: "mistral" });
const genericRefusal = () =>
  refused("You're out of Vibe allowance.", { reason: "usage_limit" });

describe("Vibe's own allowance refusal (A7)", () => {
  it("tells a spent allowance from a plain rate limit on the same code", () => {
    expect(isAllowanceExhausted(weeklyRefusal())).toBe(true);
    expect(isAllowanceExhausted(weeklyRefusal().cause)).toBe(true);
    expect(isAllowanceExhausted(genericRefusal())).toBe(true);
    expect(isAllowanceExhausted(rateLimit())).toBe(false);
    expect(isAllowanceExhausted(refused("other", { reason: "usage_limit" }, -32603))).toBe(false);
  });

  it("keeps Billing's sentence, and translates Vibe's generic one", () => {
    const balance = weekly(50, { usagePercentage: 90, resetsAt: WEEK_RESET });
    const own = translatedAllowanceError(balance, weeklyRefusal()).message;
    expect(own).toBe(`vibe-agent: Vibe refused the turn: ${BILLING_SENTENCE}`);
    expect(
      translatedAllowanceError(balance, genericRefusal()).message,
    ).toContain("wait for the reset on 2099-01-31.");
    expect(
      translatedAllowanceError(balance, refused("x".repeat(2_000), { reason: "usage_limit" }))
        .message.length,
    ).toBeLessThan(600);
  });
});

function gateRegistry(stub: ReturnType<typeof makeStubCreateAgent>, over: Partial<StubConfig> = {}) {
  void over;
  return new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    ...accountReaders(),
    allowPayg: false,
  });
}

const runInput = {
  sessionID: "ses-bill",
  cwd: "/tmp/opencode-billing",
  modelId: "fake-model-a",
  prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }],
};

describe("billing gate in the registry", () => {
  it("runs a ready account and refuses a spent allowance before dispatch", async () => {
    const ok = makeStubCreateAgent({ chunks: ["ok"] });
    const okRegistry = gateRegistry(ok);
    await okRegistry.run(runInput);
    expect(ok.calls.prompts).toHaveLength(1);
    await okRegistry.disposeAll();

    const spent = makeStubCreateAgent({
      chunks: ["ok"],
      account: readyAccount({
        budget: { usagePercentage: 100, resetAt: "2099-01-01T00:00:00Z", paygEnabled: true },
      }),
    });
    const spentRegistry = gateRegistry(spent);
    const refusal = await spentRegistry.run(runInput).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("allowance is fully spent");
    expect((refusal as Error).message).toContain("allowPayg");
    expect((refusal as Error).message).toContain("2099-01-01");
    expect(spent.calls.prompts).toEqual([]);
    await spentRegistry.disposeAll();
  });

  it("refuses a non-chat plan before any prompt", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      account: readyAccount({ plan: { kind: "api", title: "API" } }),
    });
    const registry = gateRegistry(stub);
    await expect(registry.run(runInput)).rejects.toThrow(/plan kind/);
    expect(stub.calls.prompts).toEqual([]);
    await registry.disposeAll();
  });

  it("allows PAYG when enabled and notices once per period", async () => {
    const notices: string[] = [];
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      account: readyAccount({
        budget: { usagePercentage: 100, resetAt: "2099-01-01T00:00:00Z", paygEnabled: true },
      }),
    });
    const registry = new SessionRegistry({
      createAgent: stub.createAgent,
      idleTimeoutMs: 0,
      ...accountReaders(),
      allowPayg: true,
      onNotice: (_level, message) => notices.push(message),
    });
    await registry.run(runInput);
    await registry.run({
      ...runInput,
      prompt: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "user", content: [{ type: "text", text: "again" }] },
      ],
    } as never);
    // followAccount fires after each answered turn; the second run settles
    // with no account re-read needed for the gate - notice is once per period.
    expect(notices.filter((m) => m.includes("top-up"))).toHaveLength(1);
    await registry.disposeAll();
  });
});

const followUp = {
  ...runInput,
  prompt: [
    ...runInput.prompt,
    { role: "user" as const, content: [{ type: "text" as const, text: "again" }] },
  ],
};

/** A registry whose account reads answer from `reads`, then repeat the last. */
function scriptedRegistry(
  stub: ReturnType<typeof makeStubCreateAgent>,
  reads: ReadonlyArray<unknown>,
  over: Partial<SessionRegistryDeps> = {},
) {
  const notices: string[] = [];
  const state = { reads: 0 };
  const registry = new SessionRegistry({
    createAgent: stub.createAgent,
    idleTimeoutMs: 0,
    prestart: false,
    readIdentity: async () => ({ id: "acct" }),
    readAccount: async () => {
      const answer = reads[Math.min(state.reads, reads.length - 1)];
      state.reads += 1;
      if (answer instanceof Error) throw answer;
      return await answer;
    },
    allowPayg: false,
    onNotice: (_level, message) => notices.push(message),
    ...over,
  });
  return { registry, notices, state };
}
const account = (...args: Parameters<typeof budget>) => readyAccount({ budget: budget(...args) });
const outage = new Error("billing is down");

describe("weekly gate in the registry (A7)", () => {
  it("sends nothing on a spent week, even with pay-as-you-go on for the account", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { registry } = scriptedRegistry(stub, [
      account(50, { usagePercentage: 100, resetsAt: WEEK_RESET }, true),
    ]);
    await expect(registry.run(runInput)).rejects.toThrow(/weekly Vibe allowance is fully spent/);
    expect(stub.calls.prompts).toEqual([]);
    await registry.disposeAll();
  });

  it("reads again once the spent week has reset, and runs on the new figure", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { registry } = scriptedRegistry(stub, [
      account(50, { usagePercentage: 100, resetsAt: "2020-01-06T09:00:00Z" }),
      account(50, { usagePercentage: 0 }),
    ]);
    await registry.run(runInput);
    expect(stub.calls.prompts).toHaveLength(1);
    await registry.disposeAll();
  });

  it("notices a spent week once when pay-as-you-go is allowed", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { registry, notices } = scriptedRegistry(
      stub,
      [account(50, { usagePercentage: 100, resetsAt: WEEK_RESET }, true)],
      { allowPayg: true },
    );
    await registry.run(runInput);
    await registry.run(followUp);
    await registry.disposeAll();
    expect(notices).toEqual([
      "Vibe allowance spent; turns now draw on PAYG top-up credit (resets 2099-01-05 09:00 UTC).",
    ]);
  });

  it("continues the session after Vibe itself refuses the week", async () => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      firstRunError: { error: weeklyRefusal() },
    });
    const { registry, state } = scriptedRegistry(stub, [account(50, { usagePercentage: 99 })]);
    await expect(registry.run(runInput)).rejects.toThrow(
      `vibe-agent: Vibe refused the turn: ${BILLING_SENTENCE}`,
    );
    const readsBefore = state.reads;
    const next = await registry.run(followUp);
    expect(next.text).toBe("ok");
    // Nothing ran the first time, so the refused message goes out again.
    expect(stub.calls.prompts).toHaveLength(2);
    expect(stub.calls.prompts[1]).toContain("hi");
    expect(stub.calls.prompts[1]).toContain("again");
    expect(stub.calls.creates).toBe(1);
    expect(stub.calls.loads).toEqual([]);
    // The figure held before the refusal was behind: the gate read it again.
    expect(state.reads).toBeGreaterThan(readsBefore);
    await registry.disposeAll();
  });

  it.each([
    ["weekly", weeklyRefusal, /Vibe refused the turn/],
    ["monthly", genericRefusal, /allowance on this account is used up/],
  ])("does not resend a prompt whose turn hit the %s limit after a tool ran", async (
    _name,
    refusal,
    message,
  ) => {
    const stub = makeStubCreateAgent({
      chunks: ["ok"],
      eventsOnRun: [
        { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Edit a.ts", kind: "edit" },
      ],
      firstRunError: { error: refusal(), afterEvents: true },
    });
    const { registry } = scriptedRegistry(stub, [account(50, { usagePercentage: 99 })]);
    await expect(registry.run(runInput)).rejects.toThrow(message);
    await registry.run(followUp);
    expect(stub.calls.prompts).toHaveLength(2);
    expect(stub.calls.prompts[1]).toBe("again");
    await registry.disposeAll();
  });

  it("still treats a plain rate limit as an unknown outcome", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"], firstRunError: { error: rateLimit() } });
    const { registry } = scriptedRegistry(stub, [account(50)]);
    await expect(registry.run(runInput)).rejects.toThrow(/Rate limit exceeded/);
    await expect(registry.run(followUp)).rejects.toThrow(/outcome could not be proven/);
    expect(stub.calls.prompts).toHaveLength(1);
    await registry.disposeAll();
  });
});

describe("balance refresh after a turn (A6)", () => {
  it("reads again before the next turn when the refresh failed", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { registry } = scriptedRegistry(stub, [account(99), outage, account(100)]);
    await registry.run(runInput);
    await expect(registry.run(followUp)).rejects.toThrow(/allowance is fully spent/);
    expect(stub.calls.prompts).toHaveLength(1);
    await registry.disposeAll();
  });

  it.each([
    ["a failed read", outage, /billing is down/],
    ["no budget view", readyAccount({ budget: undefined }), /could not read a budget view/],
  ])(
    "refuses the turn when the refresh and the re-read both end in %s, then recovers",
    async (_name, failure, message) => {
      const stub = makeStubCreateAgent({ chunks: ["ok"] });
      const { registry } = scriptedRegistry(stub, [account(99), failure, failure, account(50)]);
      await registry.run(runInput);
      await expect(registry.run(followUp)).rejects.toThrow(message);
      expect(stub.calls.prompts).toHaveLength(1);

      await registry.run(followUp);
      expect(stub.calls.prompts).toHaveLength(2);
      expect(stub.calls.prompts[1]).toBe("again");
      await registry.disposeAll();
    },
  );

  it("waits for a slow refresh instead of running on the old figure", async () => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    let release!: (value: unknown) => void;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { registry } = scriptedRegistry(stub, [account(99), slow]);
    await registry.run(runInput);
    const next = registry.run(followUp);
    next.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stub.calls.prompts).toHaveLength(1);
    release(account(100));
    await expect(next).rejects.toThrow(/allowance is fully spent/);
    expect(stub.calls.prompts).toHaveLength(1);
    await registry.disposeAll();
  });
});

describe("missing usage percentage (A2)", () => {
  it.each([
    ["the month", readyAccount({ budget: { paygEnabled: false } })],
    ["the week", account(10, {})],
  ])("runs the turns and warns once when %s has no figure", async (_name, answer) => {
    const stub = makeStubCreateAgent({ chunks: ["ok"] });
    const { registry, notices } = scriptedRegistry(stub, [answer]);
    await registry.run(runInput);
    await registry.run(followUp);
    expect(stub.calls.prompts).toHaveLength(2);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("did not report how much of the allowance is used");
    await registry.disposeAll();
  });
});
