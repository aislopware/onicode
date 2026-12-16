// oxlint-disable effecttsgo/node-builtin-import -- vitest loads this sequencer from the config,
// outside any Effect runtime, and only needs path.relative.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

// jsdom + Babel React Compiler transform tests carry noticeably more per-file setup overhead
// than plain Node unit tests; known heavy unit files keep explicit weights.
const UNRECORDED_REACT_SECONDS = 2.0;
const UNRECORDED_UNIT_SECONDS = 0.4;

const KNOWN_WEIGHTS: Readonly<Record<string, number>> = {
  "src/reactCompilerCoverage.test.ts": 25.0,
  "modules/oni-highlights/tests/tokenize.test.ts": 6.5,
  "scripts/generate-device-stream.test.ts": 2.1,
  "src/lib/markdownInlineFileLinks.test.ts": 1.4,
};

export function mobileTestWeight(
  key: string,
  project: string,
  weights: Readonly<Record<string, number>> = KNOWN_WEIGHTS,
): number {
  return weights[key] ?? (project === "react" ? UNRECORDED_REACT_SECONDS : UNRECORDED_UNIT_SECONDS);
}

/**
 * Balances mobile `unit` and `react` suites across shards by estimated runtime using LPT
 * (longest processing time first) and runs heaviest files first within each shard.
 */
export function selectMobileWeightedShard<
  T extends { readonly key: string; readonly project: string },
>(
  entries: ReadonlyArray<T>,
  shard: { readonly index: number; readonly count: number },
  weights: Readonly<Record<string, number>> = KNOWN_WEIGHTS,
): Array<T> {
  const ordered = entries
    .map((entry) => ({ entry, seconds: mobileTestWeight(entry.key, entry.project, weights) }))
    .toSorted(
      (a, b) =>
        b.seconds - a.seconds ||
        (a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0),
    );
  const loads = Array.from({ length: shard.count }, () => 0);
  const picked: Array<{ readonly entry: T; readonly seconds: number }> = [];
  for (const item of ordered) {
    const least = Math.min(...loads);
    const lightest = loads.indexOf(least);
    loads[lightest] = least + item.seconds;
    if (lightest === shard.index - 1) picked.push(item);
  }
  return picked.map((item) => item.entry);
}

export class MobileWeightedShardSequencer extends BaseSequencer {
  private keyOf(spec: TestSpecification): string {
    return NodePath.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
  }

  override async shard(files: TestSpecification[]) {
    const shard = this.ctx.config.shard ?? { index: 1, count: 1 };
    return selectMobileWeightedShard(
      files.map((spec) => ({
        spec,
        key: this.keyOf(spec),
        project: spec.project.name ?? "",
      })),
      shard,
    ).map((entry) => entry.spec);
  }

  override async sort(files: TestSpecification[]) {
    return files
      .map((spec) => {
        const key = this.keyOf(spec);
        return { spec, key, seconds: mobileTestWeight(key, spec.project.name ?? "") };
      })
      .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((item) => item.spec);
  }
}
