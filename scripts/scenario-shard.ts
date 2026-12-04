// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a CI helper that prints file names for the shell.
// Prints the scenario files of one shard:
//   `node scripts/scenario-shard.ts 2/6 [--priority-files <path>]`
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { shardScenarios } from "./lib/scenario-shards.ts";

function parseArgs(argv: ReadonlyArray<string>): {
  readonly shard: string;
  readonly priorityFiles: Array<string>;
} {
  let shard = "";
  const priorityFiles: Array<string> = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--priority-files") {
      const listPath = argv[i + 1];
      i += 1;
      if (listPath) {
        try {
          const content = NodeFS.readFileSync(listPath, "utf8");
          for (const line of content.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed.length > 0) priorityFiles.push(trimmed);
          }
        } catch {
          // Missing or unreadable priority list fails safe to normal LPT order.
        }
      }
      continue;
    }
    if (!arg.startsWith("-") && shard === "") {
      shard = arg;
    }
  }
  return { shard, priorityFiles };
}

const { shard, priorityFiles } = parseArgs(process.argv.slice(2));
const directory = NodePath.join(import.meta.dirname, "scenarios");
const files = NodeFS.readdirSync(directory)
  .filter((name) => name.endsWith(".e2e.ts"))
  .map((name) => `scenarios/${name}`);
const weights: Record<string, number> = JSON.parse(
  NodeFS.readFileSync(NodePath.join(directory, "shard-weights.json"), "utf8"),
);
console.log(shardScenarios(files, weights, shard, priorityFiles).join(" "));
