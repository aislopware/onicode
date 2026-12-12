import { describe, expect, it } from "@effect/vitest";
import type { UsageSpeed } from "@onicode/provider-core/server/usage";
import {
  cacheSavingsUsd,
  createOverrideRateTable,
  lookupRate,
  parseRateTable,
  priceUsage,
  priceUsageWithCacheSavings,
  PROMPT_BAND_THRESHOLDS,
  promptBandFor,
  representativePromptTokensForBand,
} from "./usagePricing.ts";

const rate = (input: number, cacheRead?: number) => ({
  input_cost_per_token: input,
  output_cost_per_token: input * 5,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }),
});

describe("usage pricing", () => {
  const totals = {
    uncachedInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
    cacheCreationTokens: 1_000_000,
    outputTokens: 1_000_000,
    reasoningTokens: 500_000,
  };
  const record = (
    model: string,
    reportedCostUsd: number | null = null,
    speed: UsageSpeed = "standard",
  ) => ({
    model,
    totals,
    reportedCostUsd,
    speed,
  });

  it("uses custom token rates ahead of public and provider-reported costs", () => {
    const table = parseRateTable({ "example-model": rate(1) });
    const overrides = createOverrideRateTable({
      "example-model": {
        inputCostPerMillionTokens: 2,
        outputCostPerMillionTokens: 8,
        cacheReadCostPerMillionTokens: 0.5,
        cacheWriteCostPerMillionTokens: 3,
      },
    });

    for (const reportedCostUsd of [null, 99]) {
      expect(priceUsage(table, record("example-model", reportedCostUsd), overrides)).toMatchObject({
        costUsd: 13.5,
        costSource: "modelPriced",
      });
    }
    expect(cacheSavingsUsd(table, record("example-model"), overrides)).toBe(1.5);
  });

  it("splits cost by category and prices the speed premium", () => {
    const table = parseRateTable({
      "claude-opus-5-5": {
        ...rate(4e-6, 4e-7),
        cache_creation_input_token_cost: 5e-6,
        provider_specific_entry: { fast: 2 },
      },
    });
    const split = (input: number, cacheRead: number, cacheWrite: number, output: number) => ({
      input: expect.closeTo(input),
      cacheRead: expect.closeTo(cacheRead),
      cacheWrite: expect.closeTo(cacheWrite),
      output: expect.closeTo(output),
    });

    expect(priceUsage(table, record("claude-opus-5-5", null, "fast"))).toEqual({
      costUsd: expect.closeTo(58.8),
      costSource: "modelPriced",
      categoryCostUsd: split(8, 0.8, 10, 40),
      speedPremiumUsd: expect.closeTo(29.4),
    });
    expect(priceUsage(table, record("claude-opus-5-5", 29.4, "fast"))).toEqual({
      costUsd: 29.4,
      costSource: "providerReported",
      categoryCostUsd: split(4, 0.4, 5, 20),
      speedPremiumUsd: expect.closeTo(14.7),
    });
    expect(priceUsage(table, record("unknown-model", 29.4, "fast"))).toMatchObject({
      costUsd: 29.4,
      categoryCostUsd: null,
      speedPremiumUsd: 0,
    });
  });

  it("prices Codex priority and ultrafast requests at their published tier rates", () => {
    const table = parseRateTable({
      "gpt-6-astra": {
        ...rate(1e-5, 1e-6),
        input_cost_per_token_priority: 2e-5,
        output_cost_per_token_priority: 1e-4,
        cache_read_input_token_cost_priority: 2e-6,
        input_cost_per_token_ultrafast: 6e-5,
        output_cost_per_token_ultrafast: 3e-4,
      },
      "gpt-6-sol": rate(2e-6, 2e-7),
    });
    const cost = (model: string, speed: UsageSpeed) =>
      priceUsage(table, record(model, null, speed)).costUsd;
    const standard = cost("gpt-6-astra", "standard");

    expect(cost("gpt-6-astra", "fast")).toBeCloseTo(2 * standard);
    expect(cost("gpt-6-astra", "ultrafast")).toBeCloseTo(6 * standard);
    expect(cacheSavingsUsd(table, record("gpt-6-astra", null, "ultrafast"))).toBeCloseTo(
      6 * cacheSavingsUsd(table, record("gpt-6-astra")),
    );
    expect(cost("gpt-6-sol", "ultrafast")).toBe(cost("gpt-6-sol", "standard"));
  });

  it("prices a request above the model's long-context threshold at its above-tier rates", () => {
    const table = parseRateTable({
      "claude-haiku-5-5": {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 5e-6,
        cache_read_input_token_cost: 1e-7,
        cache_creation_input_token_cost: 1.25e-6,
        input_cost_per_token_above_100k_tokens: 2e-6,
        output_cost_per_token_above_100k_tokens: 7.5e-6,
        cache_read_input_token_cost_above_100k_tokens: 2e-7,
        cache_creation_input_token_cost_above_100k_tokens: 2.5e-6,
      },
      "gpt-6-sol": {
        ...rate(2e-6, 2e-7),
        input_cost_per_token_priority: 4e-6,
        output_cost_per_token_priority: 2e-5,
        cache_read_input_token_cost_priority: 4e-7,
        input_cost_per_token_above_272k_tokens_priority: 8e-6,
        output_cost_per_token_above_272k_tokens_priority: 3e-5,
        cache_read_input_token_cost_above_272k_tokens_priority: 8e-7,
      },
    });
    const longRequest = (
      model: string,
      speed: UsageSpeed,
      totals: { uncached: number; cacheRead: number; cacheWrite: number; output: number },
    ) => ({
      model,
      speed,
      reportedCostUsd: null,
      totals: {
        uncachedInputTokens: totals.uncached,
        cachedInputTokens: totals.cacheRead,
        cacheCreationTokens: totals.cacheWrite,
        outputTokens: totals.output,
        reasoningTokens: 0,
      },
    });

    // The Claude prompt is input + cache read + cache write: 120K, above the 100K tier.
    expect
      .soft(
        priceUsage(
          table,
          longRequest("claude-haiku-5-5", "standard", {
            uncached: 10_000,
            cacheRead: 100_000,
            cacheWrite: 10_000,
            output: 1_000,
          }),
        ).costUsd,
      )
      .toBeCloseTo(10_000 * 2e-6 + 100_000 * 2e-7 + 10_000 * 2.5e-6 + 1_000 * 7.5e-6, 12);
    expect(
      priceUsage(
        table,
        longRequest("gpt-6-sol", "fast", {
          uncached: 20_000,
          cacheRead: 280_000,
          cacheWrite: 0,
          output: 1_000,
        }),
      ).costUsd,
    ).toBeCloseTo(20_000 * 8e-6 + 280_000 * 8e-7 + 1_000 * 3e-5, 12);
  });

  it("prices a bracketed context-tier variant at the base model's rate", () => {
    const table = parseRateTable({ "claude-fable-5-1": rate(1e-5, 2.5e-7) });

    expect(lookupRate(table, "claude-fable-5-1[1m]")).toEqual(
      lookupRate(table, "claude-fable-5-1"),
    );
    expect(lookupRate(table, "anthropic/Claude-Fable-5-1[1m]")).toBeNull();
  });

  it("adds a bare alias when every qualified entry has the same rate", () => {
    const table = parseRateTable({
      "provider-a/example-model": rate(1),
      "provider-b/example-model": rate(1),
    });

    expect(lookupRate(table, "example-model")).toEqual(
      lookupRate(table, "provider-a/example-model"),
    );
  });

  it("prices a bare name at the model maker's rate when a reseller marks it up", () => {
    const reseller = { "kyma/gemini-4-argon": rate(5.4e-6) };
    const makers = {
      "gemini/gemini-4-argon": rate(2e-6, 1e-7),
      "vertex_ai/gemini-4-argon": rate(2e-6, 1e-7),
    };

    for (const document of [
      { ...reseller, ...makers },
      { ...makers, ...reseller },
    ]) {
      const table = parseRateTable(document);
      expect(lookupRate(table, "gemini-4-argon")).toEqual(
        lookupRate(table, "gemini/gemini-4-argon"),
      );
    }
  });

  it("maps every prompt-size price tier to a band that prices identically to raw prompt tokens", () => {
    expect(PROMPT_BAND_THRESHOLDS).toEqual([
      32_000, 100_000, 128_000, 200_000, 256_000, 272_000, 512_000,
    ]);
    const tieredSpec: Record<string, unknown> = {
      input_cost_per_token: 1e-6,
      output_cost_per_token: 5e-6,
      cache_read_input_token_cost: 1e-7,
      cache_creation_input_token_cost: 1.25e-6,
      cache_creation_input_token_cost_above_1hr: 2e-6,
      input_cost_per_token_priority: 2e-6,
      output_cost_per_token_priority: 1e-5,
      cache_read_input_token_cost_priority: 2e-7,
      input_cost_per_token_ultrafast: 4e-6,
      output_cost_per_token_ultrafast: 2e-5,
      cache_read_input_token_cost_ultrafast: 4e-7,
    };
    for (const [index, threshold] of PROMPT_BAND_THRESHOLDS.entries()) {
      const k = threshold / 1_000;
      const mult = index + 2;
      tieredSpec[`input_cost_per_token_above_${k}k_tokens`] = mult * 1e-6;
      tieredSpec[`output_cost_per_token_above_${k}k_tokens`] = mult * 5e-6;
      tieredSpec[`cache_read_input_token_cost_above_${k}k_tokens`] = mult * 1e-7;
      tieredSpec[`cache_creation_input_token_cost_above_${k}k_tokens`] = mult * 1.25e-6;
      tieredSpec[`cache_creation_input_token_cost_above_1hr_above_${k}k_tokens`] = mult * 2e-6;
      tieredSpec[`input_cost_per_token_above_${k}k_tokens_priority`] = mult * 2e-6;
      tieredSpec[`output_cost_per_token_above_${k}k_tokens_priority`] = mult * 1e-5;
      tieredSpec[`cache_read_input_token_cost_above_${k}k_tokens_priority`] = mult * 2e-7;
      tieredSpec[`input_cost_per_token_above_${k}k_tokens_ultrafast`] = mult * 4e-6;
      tieredSpec[`output_cost_per_token_above_${k}k_tokens_ultrafast`] = mult * 2e-5;
      tieredSpec[`cache_read_input_token_cost_above_${k}k_tokens_ultrafast`] = mult * 4e-7;
    }
    const table = parseRateTable({ "tiered-model": tieredSpec });

    const samplePrompts = [
      0,
      10_000,
      ...PROMPT_BAND_THRESHOLDS.flatMap((threshold) => [threshold, threshold + 1]),
      1_000_000,
    ];
    for (const prompt of samplePrompts) {
      for (const modelCalls of [1, 3]) {
        const recordTotals = {
          uncachedInputTokens: Math.floor((prompt * modelCalls) / 2),
          cachedInputTokens: Math.floor((prompt * modelCalls) / 4),
          cacheCreationTokens:
            prompt * modelCalls -
            Math.floor((prompt * modelCalls) / 2) -
            Math.floor((prompt * modelCalls) / 4),
          outputTokens: 2_000,
          reasoningTokens: 500,
        };
        const band = promptBandFor(recordTotals, modelCalls);
        const rep = representativePromptTokensForBand(band);
        if (band === 0) {
          expect(rep).toBeLessThanOrEqual(PROMPT_BAND_THRESHOLDS[0]);
        } else {
          expect(rep).toBeGreaterThan(PROMPT_BAND_THRESHOLDS[band - 1]!);
          if (band < PROMPT_BAND_THRESHOLDS.length) {
            expect(rep).toBeLessThanOrEqual(PROMPT_BAND_THRESHOLDS[band]!);
          }
        }
        for (const speed of ["standard", "fast", "ultrafast"] as const) {
          const raw = {
            model: "tiered-model",
            totals: recordTotals,
            cacheCreation1hTokens: Math.min(1_000, recordTotals.cacheCreationTokens),
            reportedCostUsd: null,
            speed,
            modelCalls,
          };
          const fromRaw = priceUsageWithCacheSavings(table, raw);
          const fromBand = priceUsageWithCacheSavings(table, {
            ...raw,
            // Deliberately pass scaled multi-record totals to ensure promptBand dictates the tier.
            totals: {
              uncachedInputTokens: recordTotals.uncachedInputTokens * 5,
              cachedInputTokens: recordTotals.cachedInputTokens * 5,
              cacheCreationTokens: recordTotals.cacheCreationTokens * 5,
              outputTokens: recordTotals.outputTokens * 5,
              reasoningTokens: recordTotals.reasoningTokens * 5,
            },
            cacheCreation1hTokens: Math.min(1_000, recordTotals.cacheCreationTokens) * 5,
            modelCalls: 1,
            promptBand: band,
          });
          expect(fromBand.costUsd).toBeCloseTo(fromRaw.costUsd * 5, 10);
          expect(fromBand.cacheSavingsUsd).toBeCloseTo(fromRaw.cacheSavingsUsd * 5, 10);
          expect(fromBand.speedPremiumUsd).toBeCloseTo(fromRaw.speedPremiumUsd * 5, 10);
          expect(fromBand.costSource).toBe(fromRaw.costSource);
        }
      }
    }
  });
});
