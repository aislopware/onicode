import type { TestFilterCandidate, TestFilterContext } from "e2e";
import { describe, expect, it } from "vite-plus/test";

import {
  createChangedScenarioPriorityFilter,
  normalizeScenarioPriorityPath,
  shardScenarios,
} from "./scenario-shards.ts";

describe("shardScenarios", () => {
  const files = ["a", "b", "c", "d", "e", "f", "g"].map((name) => `scenarios/${name}.e2e.ts`);
  const weights = {
    "scenarios/a.e2e.ts": 90,
    "scenarios/b.e2e.ts": 40,
    "scenarios/c.e2e.ts": 40,
  };

  it("puts every file in exactly one shard and spreads the slow ones", () => {
    const shards = [1, 2, 3].map((index) => shardScenarios(files, weights, `${index}/3`));
    expect(shards.flat().sort()).toEqual(files);
    expect(shards[0]).toEqual(["scenarios/a.e2e.ts"]);
    expect(shards[1]).toContain("scenarios/b.e2e.ts");
    expect(shards[2]).toContain("scenarios/c.e2e.ts");
  });

  it("preserves exact LPT shard membership and moves priority files to the front of their shard", () => {
    const baseline = [1, 2, 3].map((index) => shardScenarios(files, weights, `${index}/3`));
    // Pick the alphabetically last file from shard 2 and shard 3, passed in repo-relative and scripts-relative forms.
    const shard2Last = baseline[1]!.at(-1)!;
    const shard3Last = baseline[2]!.at(-1)!;
    const prioritized = [1, 2, 3].map((index) =>
      shardScenarios(files, weights, `${index}/3`, [
        `scripts/${shard2Last}`,
        shard3Last,
        "apps/web/src/components/CommandPalette.tsx",
      ]),
    );

    // Exact same shard membership & LPT load balance on every shard.
    for (let i = 0; i < 3; i += 1) {
      expect([...prioritized[i]!].sort()).toEqual([...baseline[i]!].sort());
    }
    expect(prioritized[0]).toEqual(baseline[0]);
    expect(prioritized[1]![0]).toBe(shard2Last);
    expect(prioritized[2]![0]).toBe(shard3Last);
  });

  it("orders multiple priority files alphabetically at the front before remaining shard files", () => {
    const baselineShard2 = shardScenarios(files, weights, "2/3");
    expect(baselineShard2.length).toBeGreaterThanOrEqual(3);
    const second = baselineShard2[1]!;
    const last = baselineShard2.at(-1)!;
    const prioritized = shardScenarios(files, weights, "2/3", [
      `./scripts/${last}`,
      `scripts\\${second.replaceAll("/", "\\")}`,
    ]);
    expect(prioritized.slice(0, 2)).toEqual([second, last].sort());
    expect([...prioritized].sort()).toEqual([...baselineShard2].sort());
  });

  it("fails safe to normal LPT order when priority list is empty, unrelated, or invalid", () => {
    const baseline = shardScenarios(files, weights, "2/3");
    expect(shardScenarios(files, weights, "2/3", [])).toEqual(baseline);
    expect(
      shardScenarios(files, weights, "2/3", [
        "",
        "   ",
        "apps/web/src/App.tsx",
        "scripts/scenarios/nonexistent.e2e.ts",
        "scripts/scenarios/helper.ts",
      ]),
    ).toEqual(baseline);
  });
});

describe("normalizeScenarioPriorityPath", () => {
  it("normalizes repo-relative and scripts-relative scenario paths and ignores others", () => {
    expect(normalizeScenarioPriorityPath("scripts/scenarios/foo.e2e.ts")).toBe(
      "scenarios/foo.e2e.ts",
    );
    expect(normalizeScenarioPriorityPath("./scripts/scenarios/foo.e2e.ts")).toBe(
      "scenarios/foo.e2e.ts",
    );
    expect(normalizeScenarioPriorityPath("scenarios/bar.e2e.ts")).toBe("scenarios/bar.e2e.ts");
    expect(normalizeScenarioPriorityPath("scripts\\scenarios\\win.e2e.ts")).toBe(
      "scenarios/win.e2e.ts",
    );
    expect(normalizeScenarioPriorityPath("scripts/scenarios/helper.ts")).toBeNull();
    expect(normalizeScenarioPriorityPath("apps/web/src/foo.e2e.ts")).toBeNull();
    expect(normalizeScenarioPriorityPath("   ")).toBeNull();
  });
});

describe("createChangedScenarioPriorityFilter", () => {
  const candidates: ReadonlyArray<TestFilterCandidate> = [
    {
      id: "scenarios/alpha.e2e.ts::alpha",
      file: "scenarios/alpha.e2e.ts",
      titlePath: ["alpha"],
      tags: [],
    },
    {
      id: "scenarios/zeta.e2e.ts::zeta",
      file: "scenarios/zeta.e2e.ts",
      titlePath: ["zeta"],
      tags: [],
    },
  ];

  function makeContext(changedFiles: ReadonlyArray<string>): TestFilterContext {
    return {
      projectRoot: "/repo/scripts",
      changes: {
        base: "deadbeef",
        root: "/repo",
        files: changedFiles,
      },
      signal: new AbortController().signal,
      log: () => undefined,
      redact: (text) => text,
    };
  }

  it("scores changed scenarios with relevance 1 and never excludes any test", () => {
    const filter = createChangedScenarioPriorityFilter();
    const result = filter.filter(
      candidates,
      makeContext(["scripts/scenarios/zeta.e2e.ts", "apps/web/src/components/CommandPalette.tsx"]),
    );
    expect(result).toEqual({
      exclude: {},
      relevance: { "scenarios/zeta.e2e.ts::zeta": 1 },
      note: "prioritizing 1 changed scenario first",
    });
  });

  it("returns empty exclude and omits relevance when no candidate scenario changed", () => {
    const filter = createChangedScenarioPriorityFilter();
    const result = filter.filter(
      candidates,
      makeContext(["apps/web/src/components/CommandPalette.tsx"]),
    );
    expect(result).toEqual({ exclude: {} });
  });
});
