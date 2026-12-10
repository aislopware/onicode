import { parsePlatform } from "@onicode/devicefarm-contracts/domain";
import { Baselines, Doctor, LocalDaemon, Nuke } from "@onicode/devicefarm-core/client";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  FarmCliError,
  formatUtcTimestamp,
  printJson,
  printStdout,
  renderTable,
} from "../format.ts";
import {
  findDeviceById,
  makeResolvedClient,
  resolveActiveLease,
  tryResolveOptionalClient,
} from "../runtime.ts";
import { GlobalFlags } from "./rootFlags.ts";

const baselineListCommand = Command.make(
  "list",
  {},
  Effect.fn("Command.baseline.list")(function* () {
    const flags = yield* GlobalFlags;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths();
    const list = yield* Baselines.listBaselines(paths);
    if (flags.json) {
      yield* printJson(list);
      return;
    }
    if (list.length === 0) {
      yield* printStdout("no baselines saved");
      return;
    }
    const rows = list.map((b) => [
      b.name,
      b.platform,
      b.model || "-",
      b.os || "-",
      formatUtcTimestamp(b.created_at),
      b.stale ? `stale (${b.reason ?? "runtime missing"})` : "ready",
    ]);
    yield* printStdout(
      renderTable(["NAME", "PLATFORM", "MODEL", "OS", "CREATED (UTC)", "STATE"], rows),
    );
  }),
).pipe(Command.withAlias("ls"), Command.withDescription("List saved local device baselines"));

const baselineSaveCommand = Command.make(
  "save",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Baseline name")),
    lease: Flag.String("lease").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Active lease ID to snapshot"),
    ),
  },
  Effect.fn("Command.baseline.save")(function* ({ name, lease }) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const activeLease = yield* resolveActiveLease(client, {
      leaseId: Option.getOrUndefined(lease),
    });
    const device = yield* findDeviceById(client, activeLease.device_id).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths();
    const saved = yield* Baselines.saveBaseline(paths, {
      name,
      platform: activeLease.platform,
      deviceId: activeLease.device_id,
      model: device?.model ?? activeLease.device_name,
      os: device?.os_version ?? "",
    });
    if (flags.json) {
      yield* printJson(saved);
      return;
    }
    yield* printStdout(
      `saved baseline '${saved.name}' (${saved.platform}, ${saved.model || activeLease.device_id})`,
    );
  }),
).pipe(Command.withDescription("Save the current leased simulator state as a named baseline"));

const baselineRmCommand = Command.make(
  "rm",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Baseline name to remove")),
  },
  Effect.fn("Command.baseline.rm")(function* ({ name }) {
    const flags = yield* GlobalFlags;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths();
    const removed = yield* Baselines.removeBaseline(paths, name);
    if (!removed) {
      return yield* new FarmCliError({
        code: "NOT_FOUND",
        reason: `baseline '${name}' not found`,
        exitCode: 10,
      });
    }
    if (flags.json) {
      yield* printJson({ removed: true, name });
      return;
    }
    yield* printStdout(`removed baseline '${name}'`);
  }),
).pipe(Command.withAlias("remove"), Command.withDescription("Remove a saved baseline"));

export const baselineCommand = Command.make("baseline").pipe(
  Command.withDescription("Manage local device state baselines"),
  Command.withSubcommands([baselineListCommand, baselineSaveCommand, baselineRmCommand]),
);

export const doctorCommand = Command.make(
  "doctor",
  {
    fix: Flag.Boolean("fix").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Apply safe local fixes (stale PID cleanup, Simulator pasteboard sync)"),
    ),
    purgeOrphans: Flag.Boolean("purge-orphans").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Delete orphaned temporary staging directories"),
    ),
  },
  Effect.fn("Command.doctor")(function* ({ fix, purgeOrphans }) {
    const flags = yield* GlobalFlags;
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths();
    const hubClient = yield* tryResolveOptionalClient(flags);
    const report = yield* Doctor.runDoctor({
      paths,
      fix,
      purgeOrphans,
      hubClient,
    });

    if (flags.json) {
      yield* printJson(report);
    } else {
      const rows = report.checks.map((c) => [c.status.toUpperCase(), c.name, c.detail]);
      yield* printStdout(renderTable(["STATUS", "CHECK", "DETAIL"], rows));
      const fixes = report.checks.filter((c) => c.fix !== undefined);
      if (fixes.length > 0) {
        yield* printStdout("");
        for (const c of fixes) {
          yield* printStdout(`fix (${c.name}): ${c.fix}`);
        }
      }
      if (report.purged.length > 0) {
        yield* printStdout(`\npurged ${report.purged.length} orphaned path(s)`);
      }
    }

    if (!report.ok) {
      return yield* new FarmCliError({
        code: "DOCTOR_FAILED",
        reason: "one or more doctor checks failed",
        exitCode: 1,
        silent: true,
      });
    }
  }),
).pipe(Command.withDescription("Diagnose local tools, daemon health, and hub connectivity"));

export const nukeCommand = Command.make(
  "nuke",
  {
    deleteDevices: Flag.Boolean("delete-devices").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Also delete farm-managed simulators, emulator state, and baselines"),
    ),
    platform: Flag.String("platform").pipe(
      Flag.withAlias("p"),
      Flag.optional,
      Flag.withDescription("Limit device deletion to one platform (android, ios)"),
    ),
  },
  Effect.fn("Command.nuke")(function* (opts) {
    const flags = yield* GlobalFlags;
    const platform = Option.isSome(opts.platform) ? parsePlatform(opts.platform.value) : undefined;
    if (Option.isSome(opts.platform) && platform === undefined) {
      return yield* new FarmCliError({
        code: "INVALID_REQUEST",
        reason: `invalid platform '${opts.platform.value}' (expected android or ios)`,
        exitCode: 2,
      });
    }
    const localDaemon = yield* LocalDaemon.LocalDaemon;
    const paths = yield* localDaemon.paths();
    const report = yield* Nuke.nukeLocalState(paths, {
      deleteDevices: opts.deleteDevices,
      platform,
    });
    if (flags.json) {
      yield* printJson(report);
      return;
    }
    yield* printStdout(
      `nuked local state (stopped_daemon=${report.stopped_daemon}, removed=${report.removed_paths.length})`,
    );
    for (const note of report.notes) {
      yield* printStdout(`  - ${note}`);
    }
  }),
).pipe(Command.withDescription("Stop the local daemon and wipe local farm runtime state"));
