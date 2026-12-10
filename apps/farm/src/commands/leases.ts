import type { LeaseView } from "@onicode/devicefarm-contracts/views";
import {
  type FarmClient,
  LeaseEnv,
  LocalDaemon,
  Passthrough,
  Url,
} from "@onicode/devicefarm-core/client";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { splitCommaValues } from "../argv.ts";
import {
  csvEscape,
  FarmCliError,
  formatLeaseSummary,
  formatRelative,
  formatUtcTimestamp,
  printJson,
  printStderr,
  printStdout,
  renderTable,
  writeStdoutBytes,
} from "../format.ts";
import {
  FarmProcessInfo,
  findDeviceById,
  makeResolvedClient,
  resolveActiveLease,
  resolveAdbTarget,
  resolveLocalSimctlTarget,
} from "../runtime.ts";
import { GlobalFlags } from "./rootFlags.ts";

const disconnectBridgedAdb = Effect.fnUntraced(function* (lease: LeaseView) {
  const adb = lease.access?.adb ?? null;
  if (adb !== null && Passthrough.isBridgeAdbTarget(adb)) {
    yield* Passthrough.disconnectAdb(adb).pipe(Effect.ignore);
  }
});

const holdLeaseUntilDone = Effect.fn("Leases.holdLeaseUntilDone")(function* (
  client: FarmClient.FarmClientShape,
  lease: LeaseView,
  opts: {
    readonly minutes?: number | undefined;
    readonly bindPid?: number | undefined;
    readonly stop: boolean;
  },
) {
  const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const ttlSecs = Math.max(60, lease.expires_at - nowSecs);
  const renewEverySecs = Math.max(30, Math.min(300, Math.floor(ttlSecs / 2)));
  const renewMinutes = opts.minutes ?? Math.max(1, Math.round(ttlSecs / 60));

  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          for (;;) {
            yield* Effect.sleep(Duration.seconds(renewEverySecs));
            yield* client
              .renewLease(lease.id, renewMinutes)
              .pipe(
                Effect.catch((err) =>
                  printStderr(`warning: failed to renew lease ${lease.id}: ${err.message}`),
                ),
              );
          }
        }),
      );

      if (opts.bindPid !== undefined) {
        const targetPid = opts.bindPid;
        for (;;) {
          if (!LocalDaemon.isPidAlive(targetPid)) break;
          yield* Effect.sleep(Duration.seconds(1));
        }
      } else {
        return yield* Effect.never;
      }
    }),
  ).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        yield* client.releaseLease(lease.id, { stop: opts.stop }).pipe(Effect.ignore);
        yield* disconnectBridgedAdb(lease);
      }),
    ),
  );
});

export const leaseCommand = Command.make(
  "lease",
  {
    platform: Flag.String("platform").pipe(
      Flag.withAlias("p"),
      Flag.optional,
      Flag.withDescription("Platform filter (android, ios)"),
    ),
    kind: Flag.String("kind").pipe(
      Flag.withAlias("k"),
      Flag.optional,
      Flag.withDescription("Device kind (real, virtual)"),
    ),
    className: Flag.String("class").pipe(
      Flag.optional,
      Flag.withDescription("Device class filter"),
    ),
    model: Flag.String("model").pipe(
      Flag.withAlias("m"),
      Flag.optional,
      Flag.withDescription("Model substring filter"),
    ),
    minOs: Flag.Int("min-os").pipe(Flag.optional, Flag.withDescription("Minimum major OS version")),
    os: Flag.String("os").pipe(Flag.optional, Flag.withDescription("Exact or prefix OS version")),
    device: Flag.String("device").pipe(
      Flag.withAlias("d"),
      Flag.optional,
      Flag.withDescription("Specific device ID"),
    ),
    minutes: Flag.Int("minutes").pipe(
      Flag.withAlias("t"),
      Flag.optional,
      Flag.withDescription("Lease duration in minutes"),
    ),
    sticky: Flag.Boolean("sticky").pipe(
      Flag.optional,
      Flag.withDescription("Prefer your previously used device (--no-sticky to disable)"),
    ),
    wait: Flag.Int("wait").pipe(
      Flag.withAlias("w"),
      Flag.optional,
      Flag.withDescription("Queue wait timeout in seconds"),
    ),
    purpose: Flag.String("purpose").pipe(
      Flag.optional,
      Flag.withDescription("Reason/purpose recorded on the lease"),
    ),
    agentDevice: Flag.Boolean("agent-device").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Start an agent-device proxy for this lease"),
    ),
    mode: Flag.Literals("mode", ["slim", "full"]).pipe(
      Flag.optional,
      Flag.withDescription("iOS simulator boot mode (slim or full)"),
    ),
    except: Flag.String("except").pipe(
      Flag.atLeast(0),
      Flag.withDescription(
        "Slim simulator categories to keep enabled (comma-separated or repeatable)",
      ),
    ),
    baseline: Flag.String("baseline").pipe(
      Flag.optional,
      Flag.withDescription("Saved baseline name to restore before lease ready"),
    ),
    imageTag: Flag.String("image-tag").pipe(
      Flag.optional,
      Flag.withDescription("Virtual device image tag filter"),
    ),
    requires: Flag.String("requires").pipe(
      Flag.atLeast(0),
      Flag.withDescription("Required capabilities/tags (comma-separated or repeatable)"),
    ),
    ephemeral: Flag.Boolean("ephemeral").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Clone an ephemeral simulator for this lease"),
    ),
    runId: Flag.String("run-id").pipe(
      Flag.optional,
      Flag.withDescription("Run group ID for bulk release (defaults to CI run env)"),
    ),
    label: Flag.String("label").pipe(
      Flag.optional,
      Flag.withDescription("Human-readable label for this lease"),
    ),
    leaseId: Flag.String("lease-id").pipe(Flag.optional, Flag.withDescription("Explicit lease ID")),
    requester: Flag.String("requester").pipe(
      Flag.optional,
      Flag.withDescription("Requester identifier"),
    ),
    excludeDevices: Flag.String("exclude-device").pipe(
      Flag.atLeast(0),
      Flag.withDescription("Device IDs to exclude (comma-separated or repeatable)"),
    ),
    idempotencyKey: Flag.String("idempotency-key").pipe(
      Flag.optional,
      Flag.withDescription("Idempotency-Key header for retry-safe lease creation"),
    ),
    env: Flag.Boolean("env").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print shell export lines for the acquired lease"),
    ),
    connect: Flag.Boolean("connect").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Automatically run 'adb connect' for bridged Android leases"),
    ),
    hold: Flag.Boolean("hold").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Stay attached, auto-renew, and release on SIGINT/SIGTERM"),
    ),
    bindPid: Flag.Int("bind-pid").pipe(
      Flag.optional,
      Flag.withDescription("Hold and auto-renew until the given PID exits, then release"),
    ),
    stop: Flag.Boolean("stop").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Stop virtual device on release (with --hold or --bind-pid)"),
    ),
  },
  Effect.fn("Command.lease")(function* (opts) {
    const flags = yield* GlobalFlags;
    const info = yield* FarmProcessInfo;
    const { client, connection } = yield* makeResolvedClient(flags);

    const request: FarmClient.LeaseRequestInput = {
      platform: Option.getOrUndefined(opts.platform) ?? null,
      kind: Option.getOrUndefined(opts.kind) ?? null,
      class: Option.getOrUndefined(opts.className) ?? null,
      model: Option.getOrUndefined(opts.model) ?? null,
      min_os: Option.getOrUndefined(opts.minOs) ?? null,
      os: Option.getOrUndefined(opts.os) ?? null,
      device: Option.getOrUndefined(opts.device) ?? null,
      minutes: Option.getOrUndefined(opts.minutes) ?? null,
      sticky: Option.getOrUndefined(opts.sticky) ?? null,
      wait: Option.getOrUndefined(opts.wait) ?? null,
      purpose: Option.getOrUndefined(opts.purpose) ?? null,
      agent_device: opts.agentDevice,
      mode: Option.getOrUndefined(opts.mode) ?? null,
      except: splitCommaValues(opts.except),
      baseline: Option.getOrUndefined(opts.baseline) ?? null,
      image_tag: Option.getOrUndefined(opts.imageTag) ?? null,
      requires: splitCommaValues(opts.requires),
      ephemeral: opts.ephemeral,
      run_id: Url.resolveRunId(Option.getOrUndefined(opts.runId), info.env) ?? null,
      label: Option.getOrUndefined(opts.label) ?? null,
      lease_id: Option.getOrUndefined(opts.leaseId) ?? null,
      requester: Url.resolveRequester(Option.getOrUndefined(opts.requester), info.env, info.pid),
      exclude_devices: splitCommaValues(opts.excludeDevices),
    };

    const lease = yield* client.createLease(request, {
      idempotencyKey: Option.getOrUndefined(opts.idempotencyKey),
    });

    if (opts.connect && lease.access?.adb !== null && lease.access?.adb !== undefined) {
      if (Passthrough.isBridgeAdbTarget(lease.access.adb)) {
        yield* Passthrough.ensureAdbConnected(lease.access.adb);
      }
    }

    if (opts.env) {
      const device = yield* findDeviceById(client, lease.device_id).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      const envMap = LeaseEnv.leaseEnvMap(lease, device, connection.hubUrl);
      if (flags.json) {
        yield* printJson(envMap);
      } else {
        yield* printStdout(LeaseEnv.formatShellExports(envMap));
      }
    } else if (flags.json) {
      yield* printJson(lease);
    } else {
      const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      yield* printStdout(formatLeaseSummary(lease, nowSecs));
    }

    if (opts.hold || Option.isSome(opts.bindPid)) {
      yield* holdLeaseUntilDone(client, lease, {
        minutes: Option.getOrUndefined(opts.minutes),
        bindPid: Option.getOrUndefined(opts.bindPid),
        stop: opts.stop,
      });
    }
  }),
).pipe(Command.withDescription("Acquire an exclusive device lease"));

export const leasesCommand = Command.make(
  "leases",
  {
    all: Flag.Boolean("all").pipe(
      Flag.withAlias("a"),
      Flag.withDefault(false),
      Flag.withDescription("Include historical ended leases"),
    ),
    active: Flag.Boolean("active").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Show only currently active leases"),
    ),
    device: Flag.String("device").pipe(
      Flag.withAlias("d"),
      Flag.optional,
      Flag.withDescription("Filter by device ID"),
    ),
    principal: Flag.String("principal").pipe(
      Flag.optional,
      Flag.withDescription("Filter by principal"),
    ),
    range: Flag.String("range").pipe(
      Flag.optional,
      Flag.withDescription("Lookback window for historical leases (e.g. 24h, 7d)"),
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("n"),
      Flag.optional,
      Flag.withDescription("Maximum number of leases to return"),
    ),
    csv: Flag.Boolean("csv").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Render output as CSV"),
    ),
  },
  Effect.fn("Command.leases")(function* (opts) {
    const flags = yield* GlobalFlags;
    let fromSecs: number | undefined;
    let toSecs: number | undefined;
    if (Option.isSome(opts.range)) {
      const parsed = Url.parseRangeSecs(opts.range.value);
      if (Result.isFailure(parsed)) {
        return yield* new FarmCliError({
          code: "INVALID_REQUEST",
          reason: parsed.failure,
          exitCode: 2,
        });
      }
      toSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      fromSecs = Math.max(0, toSecs - parsed.success);
    }

    const { client } = yield* makeResolvedClient(flags);
    const list = yield* client.leases({
      all: opts.all && !opts.active,
      limit: Option.getOrUndefined(opts.limit),
      from: fromSecs,
      to: toSecs,
      principal: Option.getOrUndefined(opts.principal),
      device: Option.getOrUndefined(opts.device),
    });
    const filtered = opts.active ? list.filter((l) => l.ended_at === null) : list;

    if (flags.json) {
      yield* printJson(filtered);
      return;
    }

    if (opts.csv) {
      const header =
        "id,device_id,platform,principal,created_at,expires_at,ended_at,end_reason,purpose";
      const lines = filtered.map((l) =>
        [
          l.id,
          l.device_id,
          l.platform,
          l.principal,
          String(l.created_at),
          String(l.expires_at),
          l.ended_at !== null ? String(l.ended_at) : "",
          l.end_reason ?? "",
          l.purpose ?? "",
        ]
          .map(csvEscape)
          .join(","),
      );
      yield* printStdout([header, ...lines].join("\n"));
      return;
    }

    if (filtered.length === 0) {
      yield* printStdout("no leases found");
      return;
    }

    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const rows = filtered.map((l) => [
      l.id,
      l.device_id,
      l.platform,
      l.principal,
      l.ended_at !== null
        ? `ended (${l.end_reason ?? "released"})`
        : `active (${formatRelative(l.expires_at, nowSecs)})`,
      l.purpose ?? l.label ?? "",
    ]);
    yield* printStdout(
      renderTable(["LEASE", "DEVICE", "PLATFORM", "HOLDER", "STATE", "PURPOSE"], rows),
    );
  }),
).pipe(Command.withDescription("List active or historical leases"));

export const getCommand = Command.make(
  "get",
  {
    id: Argument.String("lease").pipe(Argument.withDescription("Lease ID")),
  },
  Effect.fn("Command.get")(function* ({ id }) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const lease = yield* client.getLease(id);
    if (flags.json) {
      yield* printJson(lease);
      return;
    }
    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    yield* printStdout(formatLeaseSummary(lease, nowSecs));
  }),
).pipe(Command.withDescription("Show full details and access endpoints for a lease"));

export const renewCommand = Command.make(
  "renew",
  {
    id: Argument.String("lease").pipe(
      Argument.optional,
      Argument.withDescription("Lease ID (defaults to active lease or FARM_LEASE)"),
    ),
    minutes: Flag.Int("minutes").pipe(
      Flag.withAlias("t"),
      Flag.optional,
      Flag.withDescription("New TTL in minutes from now"),
    ),
  },
  Effect.fn("Command.renew")(function* ({ id, minutes }) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const targetLease = yield* resolveActiveLease(client, {
      leaseId: Option.getOrUndefined(id),
    });
    const renewed = yield* client.renewLease(
      targetLease.id,
      Option.getOrUndefined(minutes) ?? null,
    );
    if (flags.json) {
      yield* printJson(renewed);
      return;
    }
    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    yield* printStdout(
      `renewed ${renewed.id} (${renewed.device_id}) until ${formatUtcTimestamp(renewed.expires_at)} (${formatRelative(renewed.expires_at, nowSecs)})`,
    );
  }),
).pipe(Command.withDescription("Extend an active lease"));

export const releaseCommand = Command.make(
  "release",
  {
    target: Argument.String("lease").pipe(
      Argument.optional,
      Argument.withDescription("Lease ID, 'all', or omit to release the single active lease"),
    ),
    run: Flag.String("run").pipe(
      Flag.optional,
      Flag.withDescription("Release all leases and cancel waiters belonging to this run_id"),
    ),
    stop: Flag.Boolean("stop").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Stop virtual devices on release"),
    ),
  },
  Effect.fn("Command.release")(function* (opts) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);

    if (Option.isSome(opts.run)) {
      const res = yield* client.releaseRun(opts.run.value, { stop: opts.stop });
      if (flags.json) {
        yield* printJson(res);
        return;
      }
      yield* printStdout(
        `released run '${res.run_id}': ${res.released_leases.length} lease(s), ${res.cancelled_waiters} waiter(s) cancelled`,
      );
      return;
    }

    const rawTarget = Option.getOrUndefined(opts.target);
    if (rawTarget !== undefined && rawTarget.toLowerCase() === "all") {
      const me = yield* client.whoami();
      const active = (yield* client.leases()).filter(
        (l) => l.ended_at === null && l.principal === me.principal,
      );
      const released: Array<string> = [];
      const failed: Array<{ readonly lease_id: string; readonly error: string }> = [];
      for (const lease of active) {
        const res = yield* client.releaseLease(lease.id, { stop: opts.stop }).pipe(Effect.result);
        if (Result.isSuccess(res)) {
          yield* disconnectBridgedAdb(lease);
          released.push(lease.id);
        } else {
          failed.push({ lease_id: lease.id, error: res.failure.message });
        }
      }
      if (flags.json) {
        yield* printJson({ ok: failed.length === 0, released, failed });
      } else if (released.length === 0 && failed.length === 0) {
        yield* printStdout("no active leases to release");
      } else {
        yield* printStdout(
          `released ${released.length} lease(s)${released.length > 0 ? `: ${released.join(", ")}` : ""}`,
        );
        for (const f of failed) {
          yield* printStderr(`failed to release ${f.lease_id}: ${f.error}`);
        }
      }
      if (failed.length > 0) {
        return yield* new FarmCliError({
          code: "PARTIAL_RELEASE",
          reason: `failed to release ${failed.length} lease(s)`,
          exitCode: 1,
          silent: true,
        });
      }
      return;
    }

    let leaseId = rawTarget;
    let leaseBefore: LeaseView | undefined;
    if (leaseId === undefined) {
      leaseBefore = yield* resolveActiveLease(client, {});
      leaseId = leaseBefore.id;
    } else {
      leaseBefore = yield* client.getLease(leaseId).pipe(Effect.orElseSucceed(() => undefined));
    }

    yield* client.releaseLease(leaseId, { stop: opts.stop });
    if (leaseBefore !== undefined) {
      yield* disconnectBridgedAdb(leaseBefore);
    }

    if (flags.json) {
      yield* printJson({ ok: true, lease_id: leaseId });
      return;
    }
    yield* printStdout(`released ${leaseId}`);
  }),
).pipe(Command.withDescription("Release a lease, all your active leases, or an entire --run"));

export const handoverCommand = Command.make(
  "handover",
  {
    id: Argument.String("lease").pipe(
      Argument.optional,
      Argument.withDescription("Lease ID (defaults to active lease or FARM_LEASE)"),
    ),
    minutes: Flag.Int("minutes").pipe(
      Flag.withAlias("t"),
      Flag.optional,
      Flag.withDescription("Handover token TTL in minutes"),
    ),
  },
  Effect.fn("Command.handover")(function* ({ id, minutes }) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const lease = yield* resolveActiveLease(client, { leaseId: Option.getOrUndefined(id) });
    const resp = yield* client.handoverLease(lease.id, Option.getOrUndefined(minutes) ?? null);
    if (flags.json) {
      yield* printJson(resp);
      return;
    }
    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const lines: Array<string> = [
      `lease:   ${resp.lease_id}`,
      `token:   ${resp.token}`,
      `expires: ${formatUtcTimestamp(resp.expires_at)} (${formatRelative(resp.expires_at, nowSecs)})`,
    ];
    if (resp.agent_device_url !== undefined) lines.push(`ad_url:  ${resp.agent_device_url}`);
    if (resp.stream_url !== undefined) lines.push(`stream:  ${resp.stream_url}`);
    if (resp.mjpeg_url !== undefined) lines.push(`mjpeg:   ${resp.mjpeg_url}`);
    if (resp.input_ws_url !== undefined) lines.push(`input:   ${resp.input_ws_url}`);
    yield* printStdout(lines.join("\n"));
  }),
).pipe(Command.withDescription("Mint a scoped handover token for sharing a leased device"));

export const screenshotCommand = Command.make(
  "screenshot",
  {
    lease: Flag.String("lease").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Lease ID to capture"),
    ),
    device: Flag.String("device").pipe(
      Flag.withAlias("d"),
      Flag.optional,
      Flag.withDescription("Device ID to capture directly"),
    ),
    out: Flag.String("out").pipe(
      Flag.withAlias("o"),
      Flag.optional,
      Flag.withDescription("Output file path, or '-' to write raw bytes to stdout"),
    ),
    format: Flag.Literals("format", ["png", "jpeg", "jpg"]).pipe(
      Flag.optional,
      Flag.withDescription("Image format for lease screenshots (png, jpeg)"),
    ),
  },
  Effect.fn("Command.screenshot")(function* (opts) {
    const flags = yield* GlobalFlags;
    const fs = yield* FileSystem.FileSystem;
    const { client } = yield* makeResolvedClient(flags);

    const shot =
      Option.isSome(opts.device) && Option.isNone(opts.lease)
        ? yield* client.deviceScreenshot(opts.device.value)
        : yield* Effect.gen(function* () {
            const active = yield* resolveActiveLease(client, {
              leaseId: Option.getOrUndefined(opts.lease),
              deviceId: Option.getOrUndefined(opts.device),
            });
            return yield* client.leaseScreenshot(active.id, {
              format: Option.getOrUndefined(opts.format),
            });
          });

    const outOpt = Option.getOrUndefined(opts.out);
    if (outOpt === "-") {
      yield* writeStdoutBytes(shot.bytes);
      return;
    }

    const ext = shot.mimeType === "image/jpeg" ? "jpg" : "png";
    const targetPath = outOpt ?? `screenshot.${ext}`;
    yield* fs.writeFile(targetPath, shot.bytes);
    if (flags.json) {
      yield* printJson({
        path: targetPath,
        mime_type: shot.mimeType,
        size_bytes: shot.bytes.byteLength,
      });
      return;
    }
    yield* printStdout(`wrote ${shot.bytes.byteLength} bytes (${shot.mimeType}) to ${targetPath}`);
  }),
).pipe(Command.withDescription("Capture a screenshot from a leased device or device ID"));

export const logsCommand = Command.make(
  "logs",
  {
    lease: Flag.String("lease").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Lease ID (defaults to active lease or FARM_LEASE)"),
    ),
    lines: Flag.Int("lines").pipe(
      Flag.withAlias("n"),
      Flag.withDefault(200),
      Flag.withDescription("Number of log lines to fetch"),
    ),
    filter: Flag.String("filter").pipe(
      Flag.optional,
      Flag.withDescription("Optional substring/tag filter"),
    ),
  },
  Effect.fn("Command.logs")(function* (opts) {
    const flags = yield* GlobalFlags;
    const { client } = yield* makeResolvedClient(flags);
    const lease = yield* resolveActiveLease(client, {
      leaseId: Option.getOrUndefined(opts.lease),
    });
    const text = yield* client.leaseLogs(lease.id, {
      lines: opts.lines,
      filter: Option.getOrUndefined(opts.filter),
    });
    if (flags.json) {
      yield* printJson({ lease_id: lease.id, device_id: lease.device_id, logs: text });
      return;
    }
    yield* printStdout(text.endsWith("\n") ? text.slice(0, -1) : text);
  }),
).pipe(Command.withDescription("Fetch recent device logs for an active lease"));

export const envCommand = Command.make(
  "env",
  {
    lease: Flag.String("lease").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Lease ID (defaults to active lease or FARM_LEASE)"),
    ),
  },
  Effect.fn("Command.env")(function* ({ lease }) {
    const flags = yield* GlobalFlags;
    const { client, connection } = yield* makeResolvedClient(flags);
    const active = yield* resolveActiveLease(client, {
      leaseId: Option.getOrUndefined(lease),
    });
    const device = yield* findDeviceById(client, active.device_id).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const envMap = LeaseEnv.leaseEnvMap(active, device, connection.hubUrl);
    if (flags.json) {
      yield* printJson(envMap);
      return;
    }
    yield* printStdout(LeaseEnv.formatShellExports(envMap));
  }),
).pipe(Command.withDescription("Print shell export statements for an active lease"));

export const installCommand = Command.make(
  "install",
  {
    app: Argument.String("path").pipe(Argument.withDescription("Path to APK, IPA, or .app bundle")),
    lease: Flag.String("lease").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Lease ID (defaults to active lease or FARM_LEASE)"),
    ),
  },
  Effect.fn("Command.install")(function* ({ app, lease }) {
    const flags = yield* GlobalFlags;
    const { client, connection } = yield* makeResolvedClient(flags);
    const active = yield* resolveActiveLease(client, {
      leaseId: Option.getOrUndefined(lease),
    });

    if (active.platform === "android") {
      const target = yield* resolveAdbTarget(client, active, connection.hubUrl);
      const code = yield* Passthrough.execAdb(target.serial, target.adbPort, [
        "install",
        "-r",
        app,
      ]);
      if (code !== 0) {
        return yield* new FarmCliError({
          code: "INSTALL_FAILED",
          reason: `adb install exited with code ${code}`,
          exitCode: code,
          silent: true,
        });
      }
      if (flags.json) yield* printJson({ ok: true, lease_id: active.id, app });
      return;
    }

    if (Url.isLoopbackUrl(connection.hubUrl)) {
      const target = yield* resolveLocalSimctlTarget(client, active, connection.hubUrl);
      const code = yield* Passthrough.execSimctl(target.udid, target.deviceSet, ["install", app]);
      if (code !== 0) {
        return yield* new FarmCliError({
          code: "INSTALL_FAILED",
          reason: `simctl install exited with code ${code}`,
          exitCode: code,
          silent: true,
        });
      }
      if (flags.json) yield* printJson({ ok: true, lease_id: active.id, app });
      return;
    }

    if (
      active.access !== null &&
      active.access.agent_device_url !== null &&
      active.access.agent_device_token !== null
    ) {
      const result = yield* client.agentDeviceRpc(active.access, "agent_device.command", {
        session: `farm-${active.id}`,
        command: "install",
        positionals: [app],
        flags: {},
      });
      if (flags.json) {
        yield* printJson({ ok: true, lease_id: active.id, app, result });
      } else {
        yield* printStdout(`installed ${app} on ${active.device_id}`);
      }
      return;
    }

    return yield* new FarmCliError({
      code: "INSTALL_UNSUPPORTED",
      reason: `cannot install onto remote iOS device ${active.device_id} without an agent-device lease`,
      exitCode: 2,
      hint: "re-acquire the lease with '--agent-device'",
    });
  }),
).pipe(Command.withDescription("Install an APK, IPA, or .app onto the leased device"));

export const openCommand = Command.make(
  "open",
  {
    target: Argument.String("target").pipe(
      Argument.withDescription("App bundle/package ID or URL to open"),
    ),
    lease: Flag.String("lease").pipe(
      Flag.withAlias("l"),
      Flag.optional,
      Flag.withDescription("Lease ID (defaults to active lease or FARM_LEASE)"),
    ),
  },
  Effect.fn("Command.open")(function* ({ target, lease }) {
    const flags = yield* GlobalFlags;
    const { client, connection } = yield* makeResolvedClient(flags);
    const active = yield* resolveActiveLease(client, {
      leaseId: Option.getOrUndefined(lease),
    });

    if (
      active.access !== null &&
      active.access.agent_device_url !== null &&
      active.access.agent_device_token !== null
    ) {
      const result = yield* client.agentDeviceRpc(active.access, "agent_device.command", {
        session: `farm-${active.id}`,
        command: "open",
        positionals: [target],
        flags: {},
      });
      if (flags.json) {
        yield* printJson({ ok: true, lease_id: active.id, target, result });
      } else {
        yield* printStdout(`opened ${target} on ${active.device_id}`);
      }
      return;
    }

    const isUrl = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(target);
    if (active.platform === "android") {
      const adb = yield* resolveAdbTarget(client, active, connection.hubUrl);
      const args = isUrl
        ? ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", target]
        : ["shell", "monkey", "-p", target, "-c", "android.intent.category.LAUNCHER", "1"];
      const code = yield* Passthrough.execAdb(adb.serial, adb.adbPort, args);
      if (code !== 0) {
        return yield* new FarmCliError({
          code: "OPEN_FAILED",
          reason: `adb open exited with code ${code}`,
          exitCode: code,
          silent: true,
        });
      }
      if (flags.json) yield* printJson({ ok: true, lease_id: active.id, target });
      return;
    }

    const sim = yield* resolveLocalSimctlTarget(client, active, connection.hubUrl);
    const code = yield* Passthrough.execSimctl(
      sim.udid,
      sim.deviceSet,
      isUrl ? ["openurl", target] : ["launch", target],
    );
    if (code !== 0) {
      return yield* new FarmCliError({
        code: "OPEN_FAILED",
        reason: `simctl open exited with code ${code}`,
        exitCode: code,
        silent: true,
      });
    }
    if (flags.json) yield* printJson({ ok: true, lease_id: active.id, target });
  }),
).pipe(Command.withDescription("Open an app or deep link on the leased device"));
