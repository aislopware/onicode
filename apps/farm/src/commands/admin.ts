import { Url } from "@onicode/devicefarm-core/client";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import type { GlobalCliFlags } from "../argv.ts";
import {
  FarmCliError,
  formatDurationSeconds,
  formatUtcTimestamp,
  printJson,
  printStdout,
  renderTable,
} from "../format.ts";
import { makeResolvedClient } from "../runtime.ts";
import { GlobalFlags } from "./rootFlags.ts";

export const runDrainAgent = Effect.fn("Admin.drainAgent")(function* (
  flags: GlobalCliFlags,
  agentId: string,
  note: string | undefined,
) {
  const { client } = yield* makeResolvedClient(flags);
  yield* client.drainAgent(agentId, note ?? null);
  if (flags.json) {
    yield* printJson({
      ok: true,
      agent: agentId,
      drained: true,
      ...(note !== undefined ? { note } : {}),
    });
    return;
  }
  yield* printStdout(
    note !== undefined ? `drained agent ${agentId} (${note})` : `drained agent ${agentId}`,
  );
});

export const runUndrainAgent = Effect.fn("Admin.undrainAgent")(function* (
  flags: GlobalCliFlags,
  agentId: string,
) {
  const { client } = yield* makeResolvedClient(flags);
  yield* client.undrainAgent(agentId);
  if (flags.json) {
    yield* printJson({ ok: true, agent: agentId, drained: false });
    return;
  }
  yield* printStdout(`undrained agent ${agentId}`);
});

export const disableCommand = Command.make(
  "disable",
  {
    device: Argument.String("device").pipe(Argument.withDescription("Device ID to disable")),
    note: Flag.String("note").pipe(
      Flag.optional,
      Flag.withDescription("Optional reason recorded in the audit log"),
    ),
  },
  Effect.fn("Command.disable")(function* ({ device, note }) {
    const flags = yield* GlobalFlags;
    const noteVal = Option.getOrUndefined(note);
    const { client } = yield* makeResolvedClient(flags);
    yield* client.disableDevice(device, noteVal ?? null);
    if (flags.json) {
      yield* printJson({
        ok: true,
        device,
        disabled: true,
        ...(noteVal !== undefined ? { note: noteVal } : {}),
      });
      return;
    }
    yield* printStdout(
      noteVal !== undefined ? `disabled ${device} (${noteVal})` : `disabled ${device}`,
    );
  }),
).pipe(Command.withDescription("Disable a device so it cannot be leased (admin)"));

export const enableCommand = Command.make(
  "enable",
  {
    device: Argument.String("device").pipe(Argument.withDescription("Device ID to enable")),
  },
  Effect.fn("Command.enable")(function* ({ device }) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    yield* client.enableDevice(device);
    if (flags.json) {
      yield* printJson({ ok: true, device, disabled: false });
      return;
    }
    yield* printStdout(`enabled ${device}`);
  }),
).pipe(Command.withDescription("Re-enable a disabled device (admin)"));

export const drainCommand = Command.make(
  "drain",
  {
    agent: Argument.String("agent").pipe(Argument.withDescription("Agent ID to drain")),
    note: Flag.String("note").pipe(Flag.optional, Flag.withDescription("Optional drain reason")),
  },
  Effect.fn("Command.drain")(function* ({ agent, note }) {
    const flags = yield* GlobalFlags;
    yield* runDrainAgent(flags, agent, Option.getOrUndefined(note));
  }),
).pipe(Command.withDescription("Drain a host agent so no new leases land on it (admin)"));

export const undrainCommand = Command.make(
  "undrain",
  {
    agent: Argument.String("agent").pipe(Argument.withDescription("Agent ID to undrain")),
  },
  Effect.fn("Command.undrain")(function* ({ agent }) {
    const flags = yield* GlobalFlags;
    yield* runUndrainAgent(flags, agent);
  }),
).pipe(Command.withDescription("Return a drained host agent to active service (admin)"));

const parseRangeWindow = Effect.fnUntraced(function* (rangeSpec: string | undefined) {
  if (rangeSpec === undefined) return { from: undefined, to: undefined };
  const parsed = Url.parseRangeSecs(rangeSpec);
  if (Result.isFailure(parsed)) {
    return yield* new FarmCliError({
      code: "INVALID_REQUEST",
      reason: parsed.failure,
      exitCode: 2,
    });
  }
  const to = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  return { from: Math.max(0, to - parsed.success), to };
});

export const auditCommand = Command.make(
  "audit",
  {
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("n"),
      Flag.optional,
      Flag.withDescription("Maximum number of entries to return"),
    ),
    principal: Flag.String("principal").pipe(
      Flag.optional,
      Flag.withDescription("Filter by principal"),
    ),
    device: Flag.String("device").pipe(Flag.optional, Flag.withDescription("Filter by device ID")),
    lease: Flag.String("lease").pipe(Flag.optional, Flag.withDescription("Filter by lease ID")),
    action: Flag.String("action").pipe(
      Flag.optional,
      Flag.withDescription("Filter by action name"),
    ),
    before: Flag.Int("before").pipe(
      Flag.optional,
      Flag.withDescription("Return entries before this audit entry ID"),
    ),
    range: Flag.String("range").pipe(
      Flag.optional,
      Flag.withDescription("Time range back from now (e.g. 24h, 7d)"),
    ),
    q: Flag.String("q").pipe(Flag.optional, Flag.withDescription("Free-text search filter")),
  },
  Effect.fn("Command.audit")(function* (opts) {
    const flags = yield* GlobalFlags;
    const window = yield* parseRangeWindow(Option.getOrUndefined(opts.range));
    const { client } = yield* makeResolvedClient(flags);
    const entries = yield* client.audit({
      limit: Option.getOrUndefined(opts.limit),
      principal: Option.getOrUndefined(opts.principal),
      device: Option.getOrUndefined(opts.device),
      lease: Option.getOrUndefined(opts.lease),
      action: Option.getOrUndefined(opts.action),
      before: Option.getOrUndefined(opts.before),
      from: window.from,
      to: window.to,
      q: Option.getOrUndefined(opts.q),
    });

    if (flags.json) {
      yield* printJson(entries);
      return;
    }
    if (entries.length === 0) {
      yield* printStdout("no audit entries");
      return;
    }
    const rows = entries.map((e) => [
      String(e.id),
      formatUtcTimestamp(e.ts),
      e.principal,
      e.action,
      e.device_id ?? "-",
      e.lease_id ?? "-",
      e.detail ?? "",
    ]);
    yield* printStdout(
      renderTable(["ID", "TIME (UTC)", "PRINCIPAL", "ACTION", "DEVICE", "LEASE", "DETAIL"], rows),
    );
  }),
).pipe(Command.withDescription("Query the hub audit log (admin)"));

export const usageCommand = Command.make(
  "usage",
  {
    range: Flag.String("range").pipe(
      Flag.withDefault("7d"),
      Flag.withDescription("Lookback window (e.g. 24h, 7d, 30d)"),
    ),
    bucket: Flag.String("bucket").pipe(
      Flag.optional,
      Flag.withDescription("Optional time-series bucket duration (e.g. 1h, 1d)"),
    ),
  },
  Effect.fn("Command.usage")(function* (opts) {
    const flags = yield* GlobalFlags;
    const window = yield* parseRangeWindow(opts.range);
    let bucketSecs: number | undefined;
    if (Option.isSome(opts.bucket)) {
      const parsed = Url.parseRangeSecs(opts.bucket.value);
      if (Result.isFailure(parsed)) {
        return yield* new FarmCliError({
          code: "INVALID_REQUEST",
          reason: parsed.failure,
          exitCode: 2,
        });
      }
      bucketSecs = parsed.success;
    }

    const { client } = yield* makeResolvedClient(flags);
    const usage = yield* client.usage({
      from: window.from,
      to: window.to,
      bucket: bucketSecs,
    });
    if (flags.json) {
      yield* printJson(usage);
      return;
    }

    const sections: Array<string> = [
      [
        `window:     ${formatUtcTimestamp(usage.from)} .. ${formatUtcTimestamp(usage.to)}`,
        `leases:     ${usage.totals.leases} (failed=${usage.totals.failed}, sticky=${usage.totals.sticky_hits})`,
        `device-hrs: ${formatDurationSeconds(usage.totals.seconds)} across ${usage.totals.principals} principal(s)`,
      ].join("\n"),
    ];

    if (usage.devices.length > 0) {
      const devRows = usage.devices.map((d) => [
        d.device_id,
        String(d.leases),
        formatDurationSeconds(d.seconds),
        String(d.principals),
      ]);
      sections.push(renderTable(["DEVICE", "LEASES", "TIME", "PRINCIPALS"], devRows));
    }

    if (usage.principals.length > 0) {
      const prinRows = usage.principals.map((p) => [
        p.principal,
        p.kind,
        String(p.leases),
        formatDurationSeconds(p.seconds),
        String(p.devices),
        formatUtcTimestamp(p.last_at),
      ]);
      sections.push(
        renderTable(["PRINCIPAL", "KIND", "LEASES", "TIME", "DEVICES", "LAST ACTIVE"], prinRows),
      );
    }

    yield* printStdout(sections.join("\n\n"));
  }),
).pipe(Command.withDescription("Show fleet lease utilization metrics"));
