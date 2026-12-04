import { describe, expect, it } from "vite-plus/test";

import { selectWeightedShard, webTestWeight } from "./weightedShardSequencer";

describe("web WeightedShardSequencer", () => {
  it("partitions every file into exactly one shard and balances browser and unit projects independently", () => {
    const weights = {
      "src/a.browser.test.tsx": 150,
      "src/b.browser.test.tsx": 85,
      "src/c.browser.test.tsx": 55,
      "src/d.browser.test.tsx": 50,
      "src/e.browser.test.tsx": 35,
      "src/f.browser.test.tsx": 25,
      "src/u1.test.ts": 24,
      "src/u2.test.ts": 6,
      "src/u3.test.ts": 5,
      "src/u4.test.ts": 4,
    };
    const entries = Object.keys(weights).map((key) => ({
      key,
      project: key.includes(".browser.") ? "browser" : "unit",
    }));

    const shards = [1, 2, 3, 4].map((index) =>
      selectWeightedShard(entries, { index, count: 4 }, weights),
    );
    const seen = shards.flat().map((entry) => entry.key);
    expect(seen.toSorted()).toEqual(Object.keys(weights).toSorted());

    // The 4 heaviest browser suites land on 4 distinct shards, never stacked together.
    const heavyBrowser = [
      "src/a.browser.test.tsx",
      "src/b.browser.test.tsx",
      "src/c.browser.test.tsx",
      "src/d.browser.test.tsx",
    ];
    const heavyShards = heavyBrowser.map((key) =>
      shards.findIndex((shard) => shard.some((entry) => entry.key === key)),
    );
    expect(new Set(heavyShards).size).toBe(4);

    // Every shard emits its heaviest files first so workers start long suites immediately.
    for (const shard of shards) {
      const shardWeights = shard.map((entry) => webTestWeight(entry.key, weights));
      expect(shardWeights).toEqual(shardWeights.toSorted((a, b) => b - a));
    }
  });

  it("uses higher default weight for unrecorded browser tests than unit tests", () => {
    expect(webTestWeight("src/new.browser.test.tsx", {})).toBeGreaterThan(
      webTestWeight("src/new.test.ts", {}),
    );
  });
});
