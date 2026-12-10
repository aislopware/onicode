#!/usr/bin/env node
// Runs `@tanstack/oracles` mutation gap verification across owned oracle targets.
// Emits a summary table to stdout and appends it to `$GITHUB_STEP_SUMMARY` when set.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

interface OracleGapTarget {
  readonly pkg: string;
  readonly source: string;
  readonly config: string;
}

const ORACLE_GAP_TARGETS: ReadonlyArray<OracleGapTarget> = [
  {
    pkg: "apps/server",
    source: "src/preview/PreviewFrameWindow.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/client-runtime",
    source: "src/pullRequestQuery.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/shared",
    source: "src/String.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/shared",
    source: "src/threadLinks.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/contracts",
    source: "src/baseSchemas.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "apps/server",
    source: "src/preview/previewCdpPolicy.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/devicefarm-contracts",
    source: "src/serveSim.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/devicefarm-core",
    source: "src/hub/Choose.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/devicefarm-core",
    source: "src/hub/AdPolicy.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "packages/tailscale",
    source: "src/localApi.ts",
    config: "vitest.oracles.config.ts",
  },
  {
    pkg: "apps/farm",
    source: "src/argv.ts",
    config: "vitest.oracles.config.ts",
  },
];

interface TargetResult {
  readonly target: string;
  readonly mutants: number;
  readonly killed: number;
  readonly gaps: number;
  readonly unowned: number;
  readonly durationMs: number;
  readonly ok: boolean;
}

function parseSummaryLine(output: string): {
  readonly mutants: number;
  readonly killed: number;
  readonly gaps: number;
  readonly unowned: number;
} {
  const match =
    /oracle-gaps: summary [a-f0-9]+: (\d+) mutants, (\d+) killed, (\d+) gaps, (\d+) unowned/.exec(
      output,
    );
  if (!match) {
    return { mutants: 0, killed: 0, gaps: 0, unowned: 0 };
  }
  return {
    mutants: Number(match[1]),
    killed: Number(match[2]),
    gaps: Number(match[3]),
    unowned: Number(match[4]),
  };
}

const runOracleGaps = Effect.fn("runOracleGaps")(function* ({
  seed,
  filter,
}: {
  readonly seed: string;
  readonly filter: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const repoRoot = path.resolve(import.meta.dirname, "..");

  const targets = Option.isSome(filter)
    ? ORACLE_GAP_TARGETS.filter((entry) => `${entry.pkg}/${entry.source}`.includes(filter.value))
    : ORACLE_GAP_TARGETS;

  if (targets.length === 0) {
    yield* Console.error(
      `No oracle-gaps targets matched filter "${Option.getOrElse(filter, () => "")}".`,
    );
    yield* Effect.sync(() => {
      process.exitCode = 2;
    });
    return;
  }

  const results: Array<TargetResult> = [];
  let anyFailure = false;

  for (const entry of targets) {
    const label = `${entry.pkg}/${entry.source}`;
    const binPath = path.join(repoRoot, entry.pkg, "node_modules", ".bin", "oracle-gaps");
    const started = yield* Clock.currentTimeMillis;

    const { exitCode, combined } = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(
            binPath,
            [
              "--package",
              entry.pkg,
              "--config",
              entry.config,
              "--source",
              entry.source,
              "--seed",
              seed,
            ],
            { cwd: repoRoot, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
          ),
        );
        const [stdoutChunks, stderrChunks, code] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { exitCode: code, combined: `${stdoutChunks}\n${stderrChunks}` };
      }),
    );

    const ended = yield* Clock.currentTimeMillis;
    const durationMs = ended - started;
    const parsed = parseSummaryLine(combined);
    const ok = exitCode === 0 && parsed.mutants > 0;
    if (!ok) {
      anyFailure = true;
      yield* Console.error(`\n[oracle-gaps] FAILED for ${label} (exit ${exitCode}):\n${combined}`);
    }
    results.push({ target: label, ...parsed, durationMs, ok });
  }

  const lines = [
    `### Oracle Mutation Gap Report (seed ${seed})`,
    "",
    "| Target | Mutants | Killed | Kill Rate | Gaps | Unowned | Duration |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...results.map((r) => {
      const pct = r.mutants > 0 ? `${((r.killed / r.mutants) * 100).toFixed(1)}%` : "n/a";
      return `| \`${r.target}\` | ${r.mutants} | ${r.killed} | ${pct} | ${r.gaps} | ${r.unowned} | ${(r.durationMs / 1000).toFixed(1)}s |`;
    }),
  ];
  const totals = results.reduce(
    (acc, r) => ({
      mutants: acc.mutants + r.mutants,
      killed: acc.killed + r.killed,
      gaps: acc.gaps + r.gaps,
      unowned: acc.unowned + r.unowned,
      durationMs: acc.durationMs + r.durationMs,
    }),
    { mutants: 0, killed: 0, gaps: 0, unowned: 0, durationMs: 0 },
  );
  const totalPct =
    totals.mutants > 0 ? `${((totals.killed / totals.mutants) * 100).toFixed(1)}%` : "n/a";
  lines.push(
    `| **Total** | **${totals.mutants}** | **${totals.killed}** | **${totalPct}** | **${totals.gaps}** | **${totals.unowned}** | **${(totals.durationMs / 1000).toFixed(1)}s** |`,
  );

  const report = `${lines.join("\n")}\n`;
  yield* Console.log(`\n${report}`);
  const summaryPath = yield* Config.option(Config.String("GITHUB_STEP_SUMMARY"));
  if (Option.isSome(summaryPath) && summaryPath.value.length > 0) {
    yield* fs.writeFileString(summaryPath.value, `\n${report}`, { flag: "a" });
  }
  if (anyFailure) {
    yield* Effect.sync(() => {
      process.exitCode = 1;
    });
  }
});

const command = Command.make(
  "run-oracle-gaps",
  {
    seed: Flag.String("seed").pipe(
      Flag.withDefault("42"),
      Flag.withDescription("Deterministic seed passed to oracle-gaps."),
    ),
    filter: Flag.String("filter").pipe(
      Flag.withDescription("Substring filter for selecting a subset of oracle targets."),
      Flag.optional,
    ),
  },
  runOracleGaps,
).pipe(Command.withDescription("Run @tanstack/oracles mutation gap checks across owned targets."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
