// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- a CI helper that prints file names or shard plans for the shell.
// Usage:
//   node scripts/scenario-shard.ts 2/3 [--suite pr|full] [--changed-files <path>] [--priority-files <path>]
//   node scripts/scenario-shard.ts --plan [--suite pr|full] [--changed-files <path>]
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  chooseDesktopShardCount,
  flattenTier1Scenarios,
  isIosOnlyScenarioSource,
  selectDesktopScenarios,
  type ScenarioSuiteMode,
  type Tier1ScenarioManifest,
} from "./lib/scenario-selection.ts";
import { shardScenarios } from "./lib/scenario-shards.ts";

function readLinesSafe(listPath: string | undefined): Array<string> {
  if (!listPath) return [];
  try {
    const content = NodeFS.readFileSync(listPath, "utf8");
    const lines: Array<string> = [];
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length > 0) lines.push(trimmed);
    }
    return lines;
  } catch {
    // Missing or unreadable path list fails safe.
    return [];
  }
}

function parseArgs(argv: ReadonlyArray<string>): {
  readonly shard: string;
  readonly plan: boolean;
  readonly suite: ScenarioSuiteMode;
  readonly changedFiles: Array<string>;
  readonly priorityFiles: Array<string>;
} {
  let shard = "";
  let plan = false;
  let suite: ScenarioSuiteMode = "full";
  const changedFiles: Array<string> = [];
  const priorityFiles: Array<string> = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--plan") {
      plan = true;
      continue;
    }
    if (arg === "--suite") {
      const value = argv[i + 1];
      i += 1;
      if (value === "pr" || value === "full") {
        suite = value;
      } else {
        throw new Error(`Unsupported --suite value: ${String(value)}`);
      }
      continue;
    }
    if (arg === "--changed-files") {
      changedFiles.push(...readLinesSafe(argv[i + 1]));
      i += 1;
      continue;
    }
    if (arg === "--priority-files") {
      priorityFiles.push(...readLinesSafe(argv[i + 1]));
      i += 1;
      continue;
    }
    if (!arg.startsWith("-") && shard === "") {
      shard = arg;
    }
  }
  return { shard, plan, suite, changedFiles, priorityFiles };
}

function loadDesktopScenarioFiles(directory: string): Array<string> {
  return NodeFS.readdirSync(directory)
    .filter((name) => name.endsWith(".e2e.ts"))
    .filter((name) => {
      const source = NodeFS.readFileSync(NodePath.join(directory, name), "utf8");
      return !isIosOnlyScenarioSource(source);
    })
    .map((name) => `scenarios/${name}`)
    .sort();
}

function loadTier1Files(directory: string, fallbackAll: ReadonlyArray<string>): Array<string> {
  try {
    const manifest: Tier1ScenarioManifest = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "tier1-pr.json"), "utf8"),
    );
    const flattened = flattenTier1Scenarios(manifest);
    return flattened.length > 0 ? flattened : [...fallbackAll];
  } catch {
    return [...fallbackAll];
  }
}

const { shard, plan, suite, changedFiles, priorityFiles } = parseArgs(process.argv.slice(2));
const directory = NodePath.join(import.meta.dirname, "scenarios");
const allDesktopFiles = loadDesktopScenarioFiles(directory);
const tier1Files = loadTier1Files(directory, allDesktopFiles);
const selection = selectDesktopScenarios({
  allDesktopFiles,
  tier1Files,
  changedPaths: changedFiles,
  suite,
});

if (plan) {
  const shardCount = chooseDesktopShardCount(selection.selected.length, suite);
  console.log(
    JSON.stringify({
      suite,
      selectedCount: selection.selected.length,
      shardCount,
      shards: Array.from({ length: shardCount }, (_, idx) => idx + 1),
      tier1Count: selection.tier1Included.length,
      changedCount: selection.changedIncluded.length,
      areaMatchedCount: selection.areaMatched.length,
      matchedAreas: selection.matchedAreas,
      cappedAreaCount: selection.cappedAreaCount,
    }),
  );
} else {
  const weights: Record<string, number> = JSON.parse(
    NodeFS.readFileSync(NodePath.join(directory, "shard-weights.json"), "utf8"),
  );
  const combinedPriority = priorityFiles.length > 0 ? priorityFiles : changedFiles;
  console.log(shardScenarios(selection.selected, weights, shard, combinedPriority).join(" "));
}
