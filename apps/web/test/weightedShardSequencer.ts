// oxlint-disable effecttsgo/node-builtin-import -- vitest loads this sequencer from the config,
// outside any Effect runtime, and only needs path.relative.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import shardWeights from "./shardWeights.json" with { type: "json" };

// Browser files have noticeably higher import/render overhead than Node unit files;
// unrecorded unit files still pay Vitest worker import/setup overhead (~0.7s on CI).
const UNRECORDED_BROWSER_SECONDS = 2.0;
const UNRECORDED_UNIT_SECONDS = 0.7;

const recordedSeconds: Readonly<Record<string, number>> = shardWeights;

export function webTestWeight(
  key: string,
  weights: Readonly<Record<string, number>> = recordedSeconds,
): number {
  return (
    weights[key] ??
    (/\.browser\.test\.[tj]sx?$/.test(key) ? UNRECORDED_BROWSER_SECONDS : UNRECORDED_UNIT_SECONDS)
  );
}

/**
 * Balances each project (`unit` and `browser`) independently by recorded runtime using LPT
 * (longest processing time first), so heavy browser suites like `ChatView` and
 * `AttachmentFilePreview` spread evenly across shards instead of clumping alphabetically.
 */
export function selectWeightedShard<T extends { readonly key: string; readonly project: string }>(
  entries: ReadonlyArray<T>,
  shard: { readonly index: number; readonly count: number },
  weights: Readonly<Record<string, number>> = recordedSeconds,
): Array<T> {
  const byProject = new Map<string, Array<{ readonly entry: T; readonly seconds: number }>>();
  for (const entry of entries) {
    const group = byProject.get(entry.project) ?? [];
    group.push({ entry, seconds: webTestWeight(entry.key, weights) });
    byProject.set(entry.project, group);
  }

  const picked: Array<{ readonly entry: T; readonly seconds: number }> = [];
  for (const [, group] of [...byProject.entries()].toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const ordered = group.toSorted(
      (a, b) =>
        b.seconds - a.seconds ||
        (a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0),
    );
    const loads = Array.from({ length: shard.count }, () => 0);
    for (const item of ordered) {
      const least = Math.min(...loads);
      const lightest = loads.indexOf(least);
      loads[lightest] = least + item.seconds;
      if (lightest === shard.index - 1) picked.push(item);
    }
  }
  return picked
    .toSorted(
      (a, b) =>
        b.seconds - a.seconds ||
        (a.entry.key < b.entry.key ? -1 : a.entry.key > b.entry.key ? 1 : 0),
    )
    .map((item) => item.entry);
}

export class WeightedShardSequencer extends BaseSequencer {
  private keyOf(spec: TestSpecification): string {
    return NodePath.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
  }

  override async shard(files: TestSpecification[]) {
    const shard = this.ctx.config.shard ?? { index: 1, count: 1 };
    return selectWeightedShard(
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
        return { spec, key, seconds: webTestWeight(key) };
      })
      .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      .map((item) => item.spec);
  }
}
