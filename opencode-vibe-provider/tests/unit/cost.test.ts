import { describe, expect, it } from "vitest";
import {
  advance,
  apiEquiv,
  costFromUpdate,
  isFreeModel,
  NOTHING,
  readPrices,
  readingFor,
} from "../../src/cost.js";

describe("cost readings", () => {
  it("decodes only strict USD charges", () => {
    expect(costFromUpdate({ cost: { amount: 0.5, currency: "USD" } })).toBe(0.5);
    expect(costFromUpdate({ cost: { amount: 0.5, currency: "EUR" } })).toBeUndefined();
    expect(costFromUpdate({ cost: { amount: -1, currency: "USD" } })).toBeUndefined();
    expect(costFromUpdate({})).toBeUndefined();
  });

  it("reconstructs API-equivalent spend from counters and a price", () => {
    const usd = apiEquiv(
      { input: 1_000_000, cached: 200_000, output: 500_000 },
      { input: 2, output: 6, cacheRead: 0.5 },
    );
    // (800k*2 + 200k*0.5 + 500k*6) / 1e6 = 1.6 + 0.1 + 3.0
    expect(usd).toBeCloseTo(4.7);
  });

  it("advances cumulatively and treats a lower reading as a restarted meter", () => {
    let spend = advance(NOTHING, 1.25);
    expect(spend.usd).toBeCloseTo(1.25);
    spend = advance(spend, 2.0);
    expect(spend.usd).toBeCloseTo(2.0);
    spend = advance(spend, 0.5);
    expect(spend.usd).toBeCloseTo(2.5);
    expect(advance(spend, undefined)).toBe(spend);
  });

  it("prefers Vibe's own charge over reconstruction", () => {
    const update = {
      cost: { amount: 3, currency: "USD" },
      _meta: { promptTokens: 10, completionTokens: 5 },
    };
    expect(
      readingFor(update, "m", { input: 100, output: 100, cacheRead: 0 }),
    ).toBe(3);
  });

  it("reads first non-tier prices from host mistral records, keyed exactly", () => {
    const prices = readPrices(
      new Map([
        ["mistral-large-4", { cost: [{ input: 2, output: 6, cache: { read: 0.5 } }] }],
        ["tiered", { cost: [{ tier: "x", input: 1, output: 1 }] }],
        ["zero", { cost: [{ input: 0, output: 0 }] }],
      ]),
    );
    expect(prices.get("mistral-large-4")).toEqual({ input: 2, output: 6, cacheRead: 0.5 });
    expect(prices.has("tiered")).toBe(false);
    expect(prices.has("zero")).toBe(false);
  });

  it("marks -vibe-free models", () => {
    expect(isFreeModel("glm-5-3-vibe-free")).toBe(true);
    expect(isFreeModel("glm-5-3")).toBe(false);
  });
});
