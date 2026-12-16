import { describe, expect, it } from "vite-plus/test";

import { mobileTestWeight, selectMobileWeightedShard } from "./weightedShardSequencer.ts";

describe("mobile WeightedShardSequencer", () => {
  it("partitions every file into one shard and balances heavy unit tests against react tests", () => {
    const entries = [
      { key: "src/reactCompilerCoverage.test.ts", project: "unit" },
      { key: "modules/oni-highlights/tests/tokenize.test.ts", project: "unit" },
      ...Array.from({ length: 24 }, (_, index) => ({
        key: `src/r${index}.test.tsx`,
        project: "react",
      })),
      ...Array.from({ length: 10 }, (_, index) => ({
        key: `src/u${index}.test.ts`,
        project: "unit",
      })),
    ];

    const shards = [1, 2].map((index) => selectMobileWeightedShard(entries, { index, count: 2 }));
    const seen = shards.flat().map((entry) => entry.key);
    expect(seen.toSorted()).toEqual(entries.map((entry) => entry.key).toSorted());

    const loads = shards.map((shard) =>
      shard.reduce((total, entry) => total + mobileTestWeight(entry.key, entry.project), 0),
    );
    expect(Math.abs(loads[0]! - loads[1]!)).toBeLessThan(5);
  });
});
