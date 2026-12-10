import type { Platform } from "@onicode/devicefarm-contracts/domain";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as LocalDaemon from "./LocalDaemon.ts";

export const AdbServerRecord = Schema.Struct({
  pid: Schema.Int,
  port: Schema.Int,
  started_at: Schema.optionalKey(Schema.Int),
});
export type AdbServerRecord = typeof AdbServerRecord.Type;

export interface NukeReport {
  readonly stopped_daemon: boolean;
  readonly removed_paths: Array<string>;
  readonly notes: Array<string>;
}

const decodeAdbServerRecordJson = Schema.decodeUnknownResult(
  Schema.fromJsonString(AdbServerRecord),
);

/** Verify a process command line belongs to our isolated `adb -P <port> nodaemon server`. */
export const isOwnAdbServerCmdline = (cmdline: string, port: number): boolean => {
  const tokens = cmdline
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return false;
  const hasAdbBin = tokens.some((tok) => {
    const parts = tok.split(/[/\\]/);
    const base = (parts[parts.length - 1] ?? tok).toLowerCase();
    return base === "adb" || base === "adb.exe";
  });
  const portStr = String(port);
  let hasPort = false;
  for (let i = 0; i + 1 < tokens.length; i++) {
    if (tokens[i] === "-P" && tokens[i + 1] === portStr) {
      hasPort = true;
      break;
    }
  }
  const hasNodaemon = tokens.includes("nodaemon");
  return hasAdbBin && hasPort && hasNodaemon;
};

const runQuietCommand = Effect.fnUntraced(function* (program: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make(program, args, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const [stdout, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout };
    }),
  ).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: "" })));
});

const sendSigterm = (pid: number): void => {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process exited between ps check and signal delivery.
  }
};

export const stopIsolatedAdbIfRecorded = Effect.fn("Nuke.stopIsolatedAdbIfRecorded")(function* (
  paths: LocalDaemon.LocalPaths,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates = [
    path.join(paths.androidHome, "adb-server.json"),
    path.join(paths.androidHome, "avd", "adb-server.json"),
  ];
  let recordPath: string | undefined;
  for (const candidate of candidates) {
    const isFile = yield* fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
    if (isFile) {
      recordPath = candidate;
      break;
    }
  }
  if (recordPath === undefined) return false;

  const raw = yield* fs.readFileString(recordPath).pipe(Effect.orElseSucceed(() => undefined));
  if (raw === undefined) return false;

  const parsed = decodeAdbServerRecordJson(raw);
  if (Result.isFailure(parsed)) {
    yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
    return false;
  }
  const rec = parsed.success;
  if (rec.pid <= 0) {
    yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
    return false;
  }

  const ps = yield* runQuietCommand("/bin/ps", ["-p", String(rec.pid), "-o", "args="]);
  if (ps.exitCode !== 0 || !isOwnAdbServerCmdline(ps.stdout, rec.port)) {
    yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
    return false;
  }

  yield* Effect.sync(() => sendSigterm(rec.pid));
  yield* fs.remove(recordPath, { force: true }).pipe(Effect.ignore);
  return true;
});

const removePathIfExists = Effect.fnUntraced(function* (target: string, removed: Array<string>) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return;
  const ok = yield* fs.remove(target, { recursive: true }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (ok) {
    removed.push(target);
  }
});

export interface NukeOptions {
  readonly deleteDevices?: boolean | undefined;
  readonly platform?: Platform | undefined;
}

export const nukeLocalState = Effect.fn("Nuke.nukeLocalState")(function* (
  paths: LocalDaemon.LocalPaths,
  options?: NukeOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const targetPlatform = options?.platform;
  const deleteDevices = options?.deleteDevices === true;

  const stoppedDaemon = yield* LocalDaemon.stopLocalDaemon(paths);
  const removedPaths: Array<string> = [];
  const notes: Array<string> = [];

  if (stoppedDaemon) {
    notes.push("stopped local farm daemon");
  }

  if (targetPlatform === undefined) {
    const statePaths = [
      paths.dbPath,
      `${paths.dbPath}-wal`,
      `${paths.dbPath}-shm`,
      paths.urlFile,
      paths.pidFile,
      paths.logFile,
      paths.seedsDir,
      path.join(paths.root, "tmp"),
      path.join(paths.root, "agent-device"),
    ];
    for (const p of statePaths) {
      yield* removePathIfExists(p, removedPaths);
    }
  }

  if (deleteDevices) {
    if (
      (targetPlatform === undefined || targetPlatform === "ios") &&
      (yield* fs.exists(paths.iosSet).pipe(Effect.orElseSucceed(() => false)))
    ) {
      if (platform === "darwin") {
        yield* runQuietCommand("/usr/bin/xcrun", [
          "simctl",
          "--set",
          paths.iosSet,
          "shutdown",
          "all",
        ]);
        yield* runQuietCommand("/usr/bin/xcrun", [
          "simctl",
          "--set",
          paths.iosSet,
          "delete",
          "all",
        ]);
      }
      yield* removePathIfExists(paths.iosSet, removedPaths);
      notes.push("removed managed iOS simulator device set");
    }

    if (targetPlatform === undefined || targetPlatform === "android") {
      if (yield* stopIsolatedAdbIfRecorded(paths)) {
        notes.push("stopped isolated Android ADB server");
      }
      if (yield* fs.exists(paths.androidHome).pipe(Effect.orElseSucceed(() => false))) {
        yield* removePathIfExists(paths.androidHome, removedPaths);
        notes.push("removed managed Android emulator state");
      }
    }

    if (
      targetPlatform === undefined &&
      (yield* fs.exists(paths.baselinesDir).pipe(Effect.orElseSucceed(() => false)))
    ) {
      yield* removePathIfExists(paths.baselinesDir, removedPaths);
      notes.push("removed saved local baselines");
    }
  } else if (targetPlatform !== undefined) {
    notes.push("pass --delete-devices to also remove managed virtual devices for this platform");
  }

  return {
    stopped_daemon: stoppedDaemon,
    removed_paths: removedPaths,
    notes,
  } satisfies NukeReport;
});
