import { IosDiagOp, isBinaryIosDiagOp } from "@onicode/devicefarm-contracts/iosDiag";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { FarmCliError, printJson, printStdout, writeStdoutBytes } from "../format.ts";
import { makeResolvedClient, resolveActiveLease } from "../runtime.ts";
import { GlobalFlags } from "./rootFlags.ts";

const leaseFlag = Flag.String("lease").pipe(
  Flag.withAlias("l"),
  Flag.optional,
  Flag.withDescription("Lease ID (defaults to active lease or FARM_LEASE)"),
);

const outFlag = Flag.String("out").pipe(
  Flag.withAlias("o"),
  Flag.optional,
  Flag.withDescription("Output file path (writes raw bytes to stdout when omitted)"),
);

const pidFlag = Flag.Int("pid").pipe(
  Flag.optional,
  Flag.withDescription("Target process ID on the iOS device"),
);

const bundleFlag = Flag.String("bundle").pipe(
  Flag.withAlias("b"),
  Flag.optional,
  Flag.withDescription("Target app bundle identifier (resolves running PID automatically)"),
);

const durationFlag = Flag.Int("duration").pipe(
  Flag.withAlias("d"),
  Flag.optional,
  Flag.withDescription("Capture duration in seconds (1-60, default 5)"),
);

const decodeIosDiagOp = Schema.decodeEffect(IosDiagOp);

const requireTarget = (
  pid: Option.Option<number>,
  bundle: Option.Option<string>,
): Effect.Effect<{ readonly pid?: number; readonly bundle_id?: string }, FarmCliError> => {
  const p = Option.getOrUndefined(pid);
  const b = Option.getOrUndefined(bundle);
  if (p !== undefined && b !== undefined) {
    return Effect.fail(
      new FarmCliError({
        code: "INVALID_ARGUMENTS",
        reason: "pass either --pid or --bundle, not both",
        exitCode: 2,
      }),
    );
  }
  if (p === undefined && b === undefined) {
    return Effect.fail(
      new FarmCliError({
        code: "INVALID_ARGUMENTS",
        reason: "pass --pid <pid> or --bundle <bundle-id>",
        exitCode: 2,
      }),
    );
  }
  return Effect.succeed({
    ...(p !== undefined ? { pid: p } : {}),
    ...(b !== undefined ? { bundle_id: b } : {}),
  });
};

const runDiag = Effect.fn("Command.ios.runDiag")(function* (
  leaseOpt: Option.Option<string>,
  rawOp: IosDiagOp,
  outOpt?: Option.Option<string>,
) {
  const op = yield* decodeIosDiagOp(rawOp).pipe(
    Effect.mapError(
      (error) =>
        new FarmCliError({
          code: "INVALID_ARGUMENTS",
          reason: `invalid iOS diagnostic arguments: ${error.message}`,
          exitCode: 2,
        }),
    ),
  );
  const outPath = outOpt === undefined ? undefined : Option.getOrUndefined(outOpt);
  if (outPath === undefined && isBinaryIosDiagOp(op)) {
    const stdio = yield* Stdio.Stdio;
    const stdoutIsTty = yield* stdio.stdoutIsTerminal;
    if (stdoutIsTty) {
      return yield* new FarmCliError({
        code: "INVALID_ARGUMENTS",
        reason: `refusing to write raw binary (${op.op}) to a terminal; pass -o <path> or -o -`,
        exitCode: 2,
      });
    }
  }

  const flags = yield* GlobalFlags;
  const { client } = yield* makeResolvedClient(flags);
  const lease = yield* resolveActiveLease(client, {
    leaseId: Option.getOrUndefined(leaseOpt),
    platform: "ios",
  });
  const result = yield* client.leaseIosDiag(lease.id, op);

  if (outPath !== undefined && outPath !== "-") {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = path.dirname(outPath);
    if (parent !== "" && parent !== ".") {
      yield* fs.makeDirectory(parent, { recursive: true });
    }
    yield* fs.writeFile(outPath, result.bytes);
    if (flags.json) {
      yield* printJson({
        lease_id: lease.id,
        device_id: lease.device_id,
        op: op.op,
        path: outPath,
        content_type: result.contentType,
        size_bytes: result.bytes.byteLength,
      });
      return;
    }
    yield* printStdout(
      `wrote ${result.bytes.byteLength} bytes (${result.contentType}) to ${outPath}`,
    );
    return;
  }

  yield* writeStdoutBytes(result.bytes);
});

const crashesLsCommand = Command.make(
  "ls",
  { lease: leaseFlag },
  Effect.fn("Command.ios.crashes.ls")(({ lease }) => runDiag(lease, { op: "crash_list" })),
).pipe(Command.withDescription("List crash logs (systemCrashLogs) on the leased iOS device"));

const crashesPullCommand = Command.make(
  "pull",
  {
    path: Argument.String("path").pipe(
      Argument.withDescription("Relative path under systemCrashLogs"),
    ),
    out: outFlag,
    lease: leaseFlag,
  },
  Effect.fn("Command.ios.crashes.pull")(({ path, out, lease }) =>
    runDiag(lease, { op: "crash_pull", path }, out),
  ),
).pipe(Command.withDescription("Download a crash report (.ips/.txt) from systemCrashLogs"));

const crashesCommand = Command.make("crashes").pipe(
  Command.withDescription("Inspect and pull iOS system crash logs (.ips, Jetsam, spindump)"),
  Command.withSubcommands([crashesLsCommand, crashesPullCommand]),
);

const containerLsCommand = Command.make(
  "ls",
  {
    bundleId: Argument.String("bundle-id").pipe(Argument.withDescription("App bundle identifier")),
    subdir: Flag.String("subdir").pipe(
      Flag.optional,
      Flag.withDescription("Optional relative subdirectory inside the app data container"),
    ),
    lease: leaseFlag,
  },
  Effect.fn("Command.ios.container.ls")(({ bundleId, subdir, lease }) => {
    const subdirectory = Option.getOrUndefined(subdir);
    return runDiag(lease, {
      op: "container_list",
      bundle_id: bundleId,
      ...(subdirectory !== undefined ? { subdirectory } : {}),
    });
  }),
).pipe(Command.withDescription("List files in an app's data container"));

const containerPullCommand = Command.make(
  "pull",
  {
    bundleId: Argument.String("bundle-id").pipe(Argument.withDescription("App bundle identifier")),
    path: Argument.String("path").pipe(
      Argument.withDescription("Relative file path inside the app data container"),
    ),
    out: outFlag,
    lease: leaseFlag,
  },
  Effect.fn("Command.ios.container.pull")(({ bundleId, path, out, lease }) =>
    runDiag(lease, { op: "container_pull", bundle_id: bundleId, path }, out),
  ),
).pipe(Command.withDescription("Download a file from an app's data container"));

const containerCommand = Command.make("container").pipe(
  Command.withDescription("Browse and pull files from a debuggable iOS app's data container"),
  Command.withSubcommands([containerLsCommand, containerPullCommand]),
);

const processesCommand = Command.make(
  "processes",
  { lease: leaseFlag },
  Effect.fn("Command.ios.processes")(({ lease }) => runDiag(lease, { op: "processes" })),
).pipe(Command.withDescription("List running processes on the leased iOS device (devicectl JSON)"));

const sysmonCommand = Command.make(
  "sysmon",
  { lease: leaseFlag },
  Effect.fn("Command.ios.sysmon")(({ lease }) => runDiag(lease, { op: "sysmon" })),
).pipe(
  Command.withDescription(
    "Snapshot per-process CPU, memory footprint, disk, and power metrics (DVT sysmon JSON)",
  ),
);

const fpsCommand = Command.make(
  "fps",
  { duration: durationFlag, lease: leaseFlag },
  Effect.fn("Command.ios.fps")(({ duration, lease }) => {
    const durationSecs = Option.getOrUndefined(duration);
    return runDiag(lease, {
      op: "fps",
      ...(durationSecs !== undefined ? { duration_secs: durationSecs } : {}),
    });
  }),
).pipe(
  Command.withDescription(
    "Stream live Core Animation FPS samples (NDJSON) on physical iPhones and vphone",
  ),
);

const graphicsCommand = Command.make(
  "graphics",
  { duration: durationFlag, lease: leaseFlag },
  Effect.fn("Command.ios.graphics")(({ duration, lease }) => {
    const durationSecs = Option.getOrUndefined(duration);
    return runDiag(lease, {
      op: "graphics",
      ...(durationSecs !== undefined ? { duration_secs: durationSecs } : {}),
    });
  }),
).pipe(Command.withDescription("Stream live GPU utilization and FPS telemetry (NDJSON)"));

const memgraphCommand = Command.make(
  "memgraph",
  { pid: pidFlag, bundle: bundleFlag, out: outFlag, lease: leaseFlag },
  Effect.fn("Command.ios.memgraph")(function* ({ pid, bundle, out, lease }) {
    const target = yield* requireTarget(pid, bundle);
    yield* runDiag(lease, { op: "memgraph", ...target }, out);
  }),
).pipe(
  Command.withDescription(
    "Capture a .memgraph heap snapshot from a debuggable app (inspect with vmmap/heap/leaks)",
  ),
);

const dyldMetricsCommand = Command.make(
  "dyld-metrics",
  { pid: pidFlag, bundle: bundleFlag, lease: leaseFlag },
  Effect.fn("Command.ios.dyldMetrics")(function* ({ pid, bundle, lease }) {
    const target = yield* requireTarget(pid, bundle);
    yield* runDiag(lease, { op: "dyld_metrics", ...target });
  }),
).pipe(
  Command.withDescription("Capture dyld launch and dynamic-loader metrics JSON for a process"),
);

const vmRegionsCommand = Command.make(
  "vm-regions",
  { pid: pidFlag, bundle: bundleFlag, lease: leaseFlag },
  Effect.fn("Command.ios.vmRegions")(function* ({ pid, bundle, lease }) {
    const target = yield* requireTarget(pid, bundle);
    yield* runDiag(lease, { op: "vm_regions", ...target });
  }),
).pipe(Command.withDescription("Dump virtual memory regions JSON for a debuggable process"));

const memoryWarningCommand = Command.make(
  "memory-warning",
  { pid: pidFlag, bundle: bundleFlag, lease: leaseFlag },
  Effect.fn("Command.ios.memoryWarning")(function* ({ pid, bundle, lease }) {
    const target = yield* requireTarget(pid, bundle);
    yield* runDiag(lease, { op: "memory_warning", ...target });
  }),
).pipe(Command.withDescription("Send a simulated memory pressure warning to an app process"));

const conditionLsCommand = Command.make(
  "ls",
  { lease: leaseFlag },
  Effect.fn("Command.ios.condition.ls")(({ lease }) => runDiag(lease, { op: "condition_list" })),
).pipe(Command.withDescription("List available Network Link Conditioner & thermal profiles"));

const conditionSetCommand = Command.make(
  "set",
  {
    profileId: Argument.String("profile-id").pipe(
      Argument.withDescription("Profile identifier from `farm ios condition ls`"),
    ),
    lease: leaseFlag,
  },
  Effect.fn("Command.ios.condition.set")(({ profileId, lease }) =>
    runDiag(lease, { op: "condition_set", profile_id: profileId }),
  ),
).pipe(
  Command.withDescription(
    "Activate a device condition (auto-cleared on `condition clear` or lease release)",
  ),
);

const conditionClearCommand = Command.make(
  "clear",
  { lease: leaseFlag },
  Effect.fn("Command.ios.condition.clear")(({ lease }) =>
    runDiag(lease, { op: "condition_clear" }),
  ),
).pipe(Command.withDescription("Clear any active induced device condition"));

const conditionCommand = Command.make("condition").pipe(
  Command.withDescription("Induce or clear iOS network & thermal conditions via DVT"),
  Command.withSubcommands([conditionLsCommand, conditionSetCommand, conditionClearCommand]),
);

export const iosCommand = Command.make("ios").pipe(
  Command.withDescription(
    "iOS device diagnostics (FPS, GPU, sysmon, memgraph, crashes, container)",
  ),
  Command.withSubcommands([
    crashesCommand,
    containerCommand,
    processesCommand,
    sysmonCommand,
    fpsCommand,
    graphicsCommand,
    memgraphCommand,
    dyldMetricsCommand,
    vmRegionsCommand,
    memoryWarningCommand,
    conditionCommand,
  ]),
);
