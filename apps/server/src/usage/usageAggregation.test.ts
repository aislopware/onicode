import { describe, expect, it } from "@effect/vitest";

import {
  preAggregateFileRecords,
  resolveModelAliases,
  retiredSlotForTimestamp,
  UsageAggregator,
  type RetiredRollupEntry,
} from "./usageAggregation.ts";
import {
  parseRateTable,
  PROMPT_BAND_THRESHOLDS,
  promptBandFor,
  type RateTable,
} from "./usagePricing.ts";
import { totalTokens, type UsageRecord } from "@onicode/provider-core/server/usage";

const rates: RateTable = new Map([
  [
    "claude-fable-5",
    {
      inputCostPerToken: 1e-5,
      outputCostPerToken: 5e-5,
      cacheReadCostPerToken: 1e-6,
      cacheCreationCostPerToken: 1.25e-5,
      cacheCreation1hCostPerToken: 2e-5,
      fast: {
        inputCostPerToken: 2e-5,
        outputCostPerToken: 1e-4,
        cacheReadCostPerToken: 2e-6,
        cacheCreationCostPerToken: 2.5e-5,
        cacheCreation1hCostPerToken: 4e-5,
      },
      ultrafast: null,
      contextTiers: [],
    },
  ],
]);

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: null,
    ...overrides,
  };
}

function aggregate(
  records: readonly UsageRecord[],
  timeZone = "UTC",
  resolution: "day" | "hour" = "day",
) {
  const hourlyBounds =
    resolution === "hour"
      ? {
          sinceTimeMs: Date.parse("2026-08-06T04:37:00.000Z"),
          untilTimeMs: Date.parse("2026-08-07T04:37:00.000Z"),
        }
      : {};
  const aggregator = new UsageAggregator({
    timeZone,
    sinceDay: "2026-08-01",
    untilDay: "2026-08-31",
    resolution,
    ...hourlyBounds,
    rates,
  });
  for (const item of records) aggregator.add(item);
  return aggregator.finish();
}

describe("UsageAggregator", () => {
  it("splits a bucket's cost by category and speed", () => {
    const [bucket] = aggregate([record(), record({ speed: "fast" })]).buckets;

    expect(bucket).toMatchObject({
      costUsd: expect.closeTo(0.016875),
      categoryCostUsd: {
        input: expect.closeTo(0.003),
        cacheRead: expect.closeTo(0.003),
        cacheWrite: expect.closeTo(0.000375),
        output: expect.closeTo(0.0075),
      },
      fastCostUsd: expect.closeTo(0.01125),
      speedPremiumUsd: expect.closeTo(0.005625),
    });
    expect(bucket).not.toHaveProperty("ultrafastCostUsd");
  });

  it("merges partial copies of a key by channel maximum in the first copy's bucket", () => {
    const zeroTotals = {
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
    const partial = record({
      dedupeKey: "msg_1:",
      speed: "fast",
      reportedCostUsd: 1,
      totals: { ...record().totals, cachedInputTokens: 1200, outputTokens: 3, reasoningTokens: 5 },
    });
    const complete = record({
      dedupeKey: "msg_1:",
      model: "claude-fable-5[1m]",
      timestampMs: Date.parse("2026-08-08T12:00:00Z"),
      sessionId: "session-fork",
      reportedCostUsd: 2,
      totals: {
        uncachedInputTokens: 2,
        cachedInputTokens: 1000,
        cacheCreationTokens: 40,
        outputTokens: 264,
        reasoningTokens: 135,
      },
    });
    const zero = { ...partial, totals: zeroTotals, reportedCostUsd: null };
    const merged = {
      reportedCostUsd: 2,
      totals: { ...complete.totals, uncachedInputTokens: 100, cachedInputTokens: 1200 },
    };

    for (const copies of [
      [zero, partial, complete, complete],
      [complete, partial, zero, zero],
    ]) {
      const aggregator = new UsageAggregator({
        timeZone: "UTC",
        sinceDay: "2026-08-01",
        untilDay: "2026-08-31",
        rates,
      });
      copies.forEach((copy, index) => aggregator.add(copy, `${index}.jsonl`));
      const result = aggregator.finish();
      const expected = aggregate([{ ...copies[0]!, ...merged }]).buckets[0];

      expect(result.duplicatesDropped).toBe(3);
      expect(result.buckets).toEqual([{ ...expected, sourcePath: "0.jsonl" }]);
    }
  });

  it("buckets by the day in the requested time zone", () => {
    const utc = aggregate([record()], "UTC");
    const losAngeles = aggregate([record()], "America/Los_Angeles");

    expect(utc.buckets[0]?.day).toBe("2026-08-07");
    expect(losAngeles.buckets[0]?.day).toBe("2026-08-06");
  });

  it("splits an hourly request into fixed buckets anchored to its exact start", () => {
    const result = aggregate(
      [
        record({ timestampMs: Date.parse("2026-08-07T02:40:13.944Z") }),
        record({ timestampMs: Date.parse("2026-08-07T03:40:13.944Z") }),
      ],
      "America/Los_Angeles",
      "hour",
    );

    expect(result.buckets.map((bucket) => [bucket.day, bucket.hourStart])).toEqual([
      ["2026-08-06", "2026-08-07T02:37:00.000Z"],
      ["2026-08-06", "2026-08-07T03:37:00.000Z"],
    ]);
  });

  it("counts tokens but not cost for a model with no rate", () => {
    const result = aggregate([record({ model: "kimi-k3" })]);

    expect(result.buckets[0]?.costUsd).toBe(0);
    expect(result.buckets[0]?.costSource).toBe("unpriced");
    expect(result.buckets[0]?.unpricedRecords).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);
  });

  it("folds a mapped model into its target and prices it there", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      modelAliases: resolveModelAliases({ "example-preview": "claude-fable-5" }),
      rateModel: () => "claude-fable",
    });
    aggregator.add(record());
    aggregator.add(record({ model: "example-preview", rateModel: "example-preview-high" }));
    const result = aggregator.finish();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.model).toBe("claude-fable-5");
    expect(result.buckets[0]?.records).toBe(2);
    expect(result.buckets[0]?.costUsd).toBeCloseTo(0.00925, 9);
    expect(result.buckets[0]?.unpricedRecords).toBe(0);
  });

  it("produces identical totals from retired_rollup and raw records across time zones, hourly windows, and all prompt tiers", () => {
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
    }
    const tieredRates = parseRateTable({ "tiered-opus": tieredSpec });

    // Build raw records spanning midnight boundaries for UTC, US, India (+05:30), Nepal (+05:45),
    // Chatham (+12:45), DST transition (2026-03-08), all 7 prompt thresholds, speeds, 1h cache writes,
    // provider-reported costs (including mixed null/reported and zero-token reported), and unpriced models.
    const timestamps = [
      Date.parse("2026-03-08T01:59:12.345Z"),
      Date.parse("2026-03-08T02:14:59.999Z"),
      Date.parse("2026-03-08T09:30:45.123Z"),
      Date.parse("2026-03-08T10:05:00.000Z"),
      Date.parse("2026-03-08T11:16:30.000Z"),
      Date.parse("2026-03-08T18:14:00.000Z"),
      Date.parse("2026-03-08T18:29:59.000Z"),
      Date.parse("2026-03-08T18:45:01.000Z"),
    ];
    const promptSizes = [12_000, ...PROMPT_BAND_THRESHOLDS.flatMap((t) => [t, t + 1]), 600_000];
    const rawRecords: UsageRecord[] = [];
    let seq = 0;
    for (const [tsIndex, ts] of timestamps.entries()) {
      for (const [pIndex, promptSize] of promptSizes.entries()) {
        const speed = (["standard", "fast", "ultrafast"] as const)[(tsIndex + pIndex) % 3]!;
        const uncached = Math.floor(promptSize * 0.2);
        const cached = Math.floor(promptSize * 0.6);
        const write = promptSize - uncached - cached;
        rawRecords.push(
          record({
            timestampMs: ts,
            model: "tiered-opus",
            sessionId: `sess-${tsIndex % 3}`,
            speed,
            totals: {
              uncachedInputTokens: uncached,
              cachedInputTokens: cached,
              cacheCreationTokens: write,
              outputTokens: 500 + pIndex * 10,
              reasoningTokens: 100,
            },
            cacheCreation1hTokens: Math.min(write, 2_000),
            reportedCostUsd: null,
            dedupeKey: `k-${seq++}`,
          }),
        );
      }
      // Also include mixed provider-reported, zero-token reported, and unpriced records in the same slot.
      rawRecords.push(
        record({
          timestampMs: ts + 30_000,
          model: "tiered-opus",
          sessionId: "sess-reported",
          reportedCostUsd: 0.42,
          dedupeKey: `k-${seq++}`,
        }),
        record({
          timestampMs: ts + 45_000,
          model: "tiered-opus",
          sessionId: "sess-reported",
          totals: {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          reportedCostUsd: 0.15,
          dedupeKey: `k-${seq++}`,
        }),
        record({
          timestampMs: ts + 50_000,
          model: "unlisted-future-model",
          sessionId: "sess-unpriced",
          reportedCostUsd: null,
          dedupeKey: `k-${seq++}`,
        }),
      );
    }

    // Fold raw records into retired_rollup entries identically to SQLite retirement.
    const rollupMap = new Map<string, RetiredRollupEntry>();
    for (const rec of rawRecords) {
      const slot = retiredSlotForTimestamp(rec.timestampMs)!;
      const band = promptBandFor(rec.totals, rec.modelCalls);
      const hasReported =
        rec.reportedCostUsd === null || !Number.isFinite(rec.reportedCostUsd)
          ? 0
          : totalTokens(rec.totals) > 0
            ? 1
            : 2;
      const key = JSON.stringify([
        slot,
        rec.provider,
        rec.model,
        rec.rateModel ?? "",
        rec.speed,
        band,
        rec.sessionId,
        hasReported,
      ]);
      const oneHour = Math.min(rec.cacheCreation1hTokens ?? 0, rec.totals.cacheCreationTokens);
      const existing = rollupMap.get(key);
      if (existing === undefined) {
        rollupMap.set(key, {
          slot,
          provider: rec.provider,
          model: rec.model,
          ...(rec.rateModel === undefined ? {} : { rateModel: rec.rateModel }),
          speed: rec.speed,
          promptBand: band,
          sessionId: rec.sessionId,
          totals: { ...rec.totals },
          cacheCreation1hTokens: oneHour,
          reportedCostUsd: hasReported === 0 ? null : rec.reportedCostUsd,
          records: 1,
          modelCalls: Math.max(1, rec.modelCalls ?? 1),
        });
      } else {
        rollupMap.set(key, {
          ...existing,
          totals: {
            uncachedInputTokens:
              existing.totals.uncachedInputTokens + rec.totals.uncachedInputTokens,
            cachedInputTokens: existing.totals.cachedInputTokens + rec.totals.cachedInputTokens,
            cacheCreationTokens:
              existing.totals.cacheCreationTokens + rec.totals.cacheCreationTokens,
            outputTokens: existing.totals.outputTokens + rec.totals.outputTokens,
            reasoningTokens: existing.totals.reasoningTokens + rec.totals.reasoningTokens,
          },
          cacheCreation1hTokens: (existing.cacheCreation1hTokens ?? 0) + oneHour,
          reportedCostUsd:
            hasReported === 0 ? null : (existing.reportedCostUsd ?? 0) + (rec.reportedCostUsd ?? 0),
          records: existing.records + 1,
          modelCalls: existing.modelCalls + Math.max(1, rec.modelCalls ?? 1),
        });
      }
    }
    const rollups = [...rollupMap.values()];

    const assertBucketsMatch = (
      rawBuckets: ReturnType<UsageAggregator["finish"]>["buckets"],
      rollupBuckets: ReturnType<UsageAggregator["finish"]>["buckets"],
    ) => {
      expect(rollupBuckets).toHaveLength(rawBuckets.length);
      for (const [index, expected] of rawBuckets.entries()) {
        const actual = rollupBuckets[index]!;
        expect(actual.day).toBe(expected.day);
        expect(actual.hourStart).toBe(expected.hourStart);
        expect(actual.provider).toBe(expected.provider);
        expect(actual.model).toBe(expected.model);
        expect(actual.sourcePath).toBe(expected.sourcePath);
        expect(actual.totals).toEqual(expected.totals);
        expect(actual.costSource).toBe(expected.costSource);
        expect(actual.records).toBe(expected.records);
        expect(actual.unpricedRecords).toBe(expected.unpricedRecords);
        expect(actual.unpricedTokens).toBe(expected.unpricedTokens);
        expect(actual.sessions).toBe(expected.sessions);
        expect(actual.costUsd).toBeCloseTo(expected.costUsd, 9);
        expect(actual.cacheSavingsUsd).toBeCloseTo(expected.cacheSavingsUsd, 9);
        expect(actual.fastCostUsd ?? 0).toBeCloseTo(expected.fastCostUsd ?? 0, 6);
        expect(actual.ultrafastCostUsd ?? 0).toBeCloseTo(expected.ultrafastCostUsd ?? 0, 6);
        expect(actual.speedPremiumUsd ?? 0).toBeCloseTo(expected.speedPremiumUsd ?? 0, 6);
        if (expected.categoryCostUsd === undefined) {
          expect(actual.categoryCostUsd).toBeUndefined();
        } else {
          expect(actual.categoryCostUsd?.input).toBeCloseTo(expected.categoryCostUsd.input, 6);
          expect(actual.categoryCostUsd?.cacheRead).toBeCloseTo(
            expected.categoryCostUsd.cacheRead,
            6,
          );
          expect(actual.categoryCostUsd?.cacheWrite).toBeCloseTo(
            expected.categoryCostUsd.cacheWrite,
            6,
          );
          expect(actual.categoryCostUsd?.output).toBeCloseTo(expected.categoryCostUsd.output, 6);
        }
      }
    };

    for (const timeZone of [
      "UTC",
      "America/Los_Angeles",
      "America/New_York",
      "Asia/Kolkata",
      "Asia/Kathmandu",
      "Pacific/Chatham",
    ]) {
      const rawAgg = new UsageAggregator({
        timeZone,
        sinceDay: "2026-03-07",
        untilDay: "2026-03-10",
        rates: tieredRates,
      });
      const rollupAgg = new UsageAggregator({
        timeZone,
        sinceDay: "2026-03-07",
        untilDay: "2026-03-10",
        rates: tieredRates,
      });
      for (const rec of rawRecords) rawAgg.add(rec, "/projects");
      for (const entry of rollups) rollupAgg.addRetiredRollup(entry, "/projects");
      assertBucketsMatch(rawAgg.finish().buckets, rollupAgg.finish().buckets);
    }

    // Hourly window aligned to 15-minute / hour boundaries.
    const hourlyOptions = {
      timeZone: "America/Los_Angeles",
      sinceDay: "2026-03-07",
      untilDay: "2026-03-09",
      resolution: "hour" as const,
      sinceTimeMs: Date.parse("2026-03-08T01:00:00.000Z"),
      untilTimeMs: Date.parse("2026-03-08T20:00:00.000Z"),
      rates: tieredRates,
    };
    const rawHourly = new UsageAggregator(hourlyOptions);
    const rollupHourly = new UsageAggregator(hourlyOptions);
    for (const rec of rawRecords) rawHourly.add(rec, "/projects");
    for (const entry of rollups) rollupHourly.addRetiredRollup(entry, "/projects");
    assertBucketsMatch(rawHourly.finish().buckets, rollupHourly.finish().buckets);
  });

  it("keeps sessions when a file switches model and then returns", () => {
    const rows = [
      record(),
      record({ sessionId: "s2" }),
      record({ model: "other" }),
      record({ sessionId: "s3" }),
    ];
    const { buckets } = preAggregateFileRecords(rows, { rates, timeZone: "UTC" });
    expect(buckets.map((b) => [b.model, b.records, b.sessionIds])).toEqual([
      ["claude-fable-5", 3, ["session-a", "s2", "s3"]],
      ["other", 1, ["session-a"]],
    ]);
  });
});
