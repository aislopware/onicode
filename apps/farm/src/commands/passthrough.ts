import { LeaseEnv, Passthrough } from "@onicode/devicefarm-core/client";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { PreSplitPassthrough } from "../argv.ts";
import { FarmCliError, printStderr, printStdout } from "../format.ts";
import {
  adStateDirForLease,
  buildLeaseRequestFromRunSelector,
  FarmProcessInfo,
  findDeviceById,
  makeResolvedClient,
  requireAgentDeviceAccess,
  resolveActiveLease,
  resolveAdbTarget,
  resolveLocalSimctlTarget,
} from "../runtime.ts";

const PASSTHROUGH_HELP: Readonly<Record<PreSplitPassthrough["kind"], string>> = {
  adb: [
    "Usage: farm [global-flags] adb [--lease <id>] [--device <id>] [--] <adb-args...>",
    "",
    "Run an adb command against your leased Android device.",
    "Device targeting flags (-s, -H, -P) and server lifecycle commands are blocked.",
    "",
    "Examples:",
    "  farm adb shell getprop ro.build.version.release",
    "  farm adb --lease l_abc123 -- install -r app.apk",
  ].join("\n"),
  simctl: [
    "Usage: farm [global-flags] simctl [--lease <id>] [--device <id>] [--] <simctl-args...>",
    "",
    "Run xcrun simctl against your locally leased iOS simulator.",
    "Destructive fleet subcommands and cross-UDID overrides are blocked.",
    "",
    "Examples:",
    "  farm simctl openurl https://example.com",
    "  farm simctl --lease l_abc123 -- launch com.example.app",
  ].join("\n"),
  ad: [
    "Usage: farm [global-flags] ad [--lease <id>] [--] <agent-device-args...>",
    "",
    "Run agent-device CLI commands against a leased device's proxy.",
    "Session, state directory, and device targeting flags are managed automatically.",
    "",
    "Examples:",
    "  farm ad snapshot -i",
    "  farm ad --lease l_abc123 -- open com.example.app",
  ].join("\n"),
  run: [
    "Usage: farm [global-flags] run [lease-flags] [--] <command> [args...]",
    "",
    "Lease a device, export lease environment variables, keep the lease renewed",
    "while <command> runs, and release the lease cleanly when it exits.",
    "",
    "Lease flags:",
    "  -p, --platform <android|ios>   -k, --kind <real|virtual>    -m, --model <text>",
    "  -d, --device <id>              -t, --minutes <n>            -w, --wait <secs>",
    "  --os <ver>  --min-os <n>       --sticky / --no-sticky       --purpose <text>",
    "  --agent-device                 --mode <slim|full>           --baseline <name>",
    "  --ephemeral                    --run-id <id>                --label <text>",
    "  --connect                      --stop",
    "",
    "Examples:",
    "  farm run --platform android -- ./gradlew connectedAndroidTest",
    "  farm run --platform ios --agent-device -- npm run e2e",
  ].join("\n"),
};

export const runPassthrough = Effect.fn("Command.passthrough")(function* (
  target: PreSplitPassthrough,
) {
  if (target.helpRequested) {
    yield* printStdout(PASSTHROUGH_HELP[target.kind]);
    return 0;
  }

  switch (target.kind) {
    case "adb": {
      if (target.passthroughArgs.length === 0) {
        return yield* new FarmCliError({
          code: "INVALID_REQUEST",
          reason: "expected an adb subcommand (e.g. 'farm adb shell getprop')",
          exitCode: 2,
        });
      }
      const { client, connection } = yield* makeResolvedClient(target.globalFlags);
      const lease = yield* resolveActiveLease(client, {
        leaseId: target.lease,
        deviceId: target.device,
        platform: "android",
      });
      const adb = yield* resolveAdbTarget(client, lease, connection.hubUrl);
      return yield* Passthrough.execAdb(adb.serial, adb.adbPort, target.passthroughArgs);
    }

    case "simctl": {
      if (target.passthroughArgs.length === 0) {
        return yield* new FarmCliError({
          code: "INVALID_REQUEST",
          reason: "expected a simctl subcommand (e.g. 'farm simctl openurl https://example.com')",
          exitCode: 2,
        });
      }
      const { client, connection } = yield* makeResolvedClient(target.globalFlags);
      const lease = yield* resolveActiveLease(client, {
        leaseId: target.lease,
        deviceId: target.device,
        platform: "ios",
      });
      const sim = yield* resolveLocalSimctlTarget(client, lease, connection.hubUrl);
      return yield* Passthrough.execSimctl(sim.udid, sim.deviceSet, target.passthroughArgs);
    }

    case "ad": {
      if (target.passthroughArgs.length === 0) {
        return yield* new FarmCliError({
          code: "INVALID_REQUEST",
          reason: "expected an agent-device subcommand (e.g. 'farm ad snapshot -i')",
          exitCode: 2,
        });
      }
      const { client } = yield* makeResolvedClient(target.globalFlags);
      const lease = yield* resolveActiveLease(client, {
        leaseId: target.lease,
        deviceId: target.device,
      });
      const ad = yield* requireAgentDeviceAccess(lease);
      const stateDir = yield* adStateDirForLease(lease.id);
      return yield* Passthrough.execAd(
        lease.id,
        stateDir,
        ad.url,
        ad.token,
        target.passthroughArgs,
      );
    }

    case "run": {
      const program = target.commandArgs[0];
      if (program === undefined) {
        return yield* new FarmCliError({
          code: "INVALID_REQUEST",
          reason: "expected a command to run (e.g. 'farm run --platform ios -- <cmd>')",
          exitCode: 2,
        });
      }
      const cmdArgs = target.commandArgs.slice(1);
      const info = yield* FarmProcessInfo;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { client, connection } = yield* makeResolvedClient(target.globalFlags);

      const leaseReq = buildLeaseRequestFromRunSelector(target.selector, info);
      const lease = yield* client.createLease(leaseReq);
      const adbAddr = lease.access?.adb ?? null;

      return yield* Effect.scoped(
        Effect.gen(function* () {
          if (
            target.selector.connect &&
            adbAddr !== null &&
            Passthrough.isBridgeAdbTarget(adbAddr)
          ) {
            yield* Passthrough.ensureAdbConnected(adbAddr);
          }

          const device = yield* findDeviceById(client, lease.device_id).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          const leaseEnv = LeaseEnv.leaseEnvMap(lease, device, connection.hubUrl);

          const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const ttlSecs = Math.max(60, lease.expires_at - nowSecs);
          const renewEverySecs = Math.max(30, Math.min(300, Math.floor(ttlSecs / 2)));
          const renewMinutes = target.selector.minutes ?? Math.max(1, Math.round(ttlSecs / 60));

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

          const child = ChildProcess.make(program, cmdArgs, {
            stdin: "inherit",
            stdout: "inherit",
            stderr: "inherit",
            env: { ...leaseEnv },
            extendEnv: true,
          });
          const handle = yield* spawner.spawn(child).pipe(
            Effect.mapError(
              (cause) =>
                new FarmCliError({
                  code: "SPAWN_FAILED",
                  reason: `failed to spawn '${program}': ${cause instanceof Error ? cause.message : String(cause)}`,
                  exitCode: 1,
                }),
            ),
          );
          const exitCode = yield* handle.exitCode;
          return Number(exitCode);
        }),
      ).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* client
              .releaseLease(lease.id, { stop: target.selector.stopOnRelease })
              .pipe(Effect.ignore);
            if (adbAddr !== null && Passthrough.isBridgeAdbTarget(adbAddr)) {
              yield* Passthrough.disconnectAdb(adbAddr).pipe(Effect.ignore);
            }
          }),
        ),
      );
    }
  }
});

// Help stubs so `farm --help` documents the pre-split passthrough commands.
export const adbHelpCommand = Command.make("adb", {}, () => printStdout(PASSTHROUGH_HELP.adb)).pipe(
  Command.withDescription("Run adb against a leased Android device"),
);

export const simctlHelpCommand = Command.make("simctl", {}, () =>
  printStdout(PASSTHROUGH_HELP.simctl),
).pipe(Command.withDescription("Run xcrun simctl against a locally leased iOS simulator"));

export const adHelpCommand = Command.make("ad", {}, () => printStdout(PASSTHROUGH_HELP.ad)).pipe(
  Command.withDescription("Run agent-device CLI against a leased device proxy"),
);

export const runHelpCommand = Command.make("run", {}, () => printStdout(PASSTHROUGH_HELP.run)).pipe(
  Command.withDescription("Lease a device, run a command with lease env, and release on exit"),
);
