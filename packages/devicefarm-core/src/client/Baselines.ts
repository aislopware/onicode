import { Platform } from "@onicode/devicefarm-contracts/domain";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ConfigStore from "./ConfigStore.ts";
import type { LocalPaths } from "./LocalDaemon.ts";
import { nonEmptyTrimmed } from "./url.ts";

export const BaselineInfo = Schema.Struct({
  name: Schema.String,
  platform: Platform,
  model: Schema.String,
  os: Schema.String,
  created_at: Schema.Int,
  stale: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type BaselineInfo = typeof BaselineInfo.Type;

export class BaselineError extends Schema.TaggedError<BaselineError>()("BaselineError", {
  operation: Schema.Literals(["validate", "list", "save", "remove"]),
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

const decodeBaselineInfoJson = Schema.decodeUnknownResult(Schema.fromJsonString(BaselineInfo));

const formatBaselineJson = (info: BaselineInfo): string => `${JSON.stringify(info, null, 2)}\n`;

export const validateBaselineName = (name: string): Result.Result<string, BaselineError> => {
  if (name.length === 0 || name.length > 64) {
    return Result.fail(
      new BaselineError({
        operation: "validate",
        reason: `baseline name \`${name}\` must be 1..=64 characters`,
      }),
    );
  }
  if (!/^[A-Za-z0-9]/.test(name)) {
    return Result.fail(
      new BaselineError({
        operation: "validate",
        reason: `baseline name \`${name}\` must start with an ASCII letter or digit`,
      }),
    );
  }
  if (name.includes("..")) {
    return Result.fail(
      new BaselineError({
        operation: "validate",
        reason: `baseline name \`${name}\` must not contain \`..\``,
      }),
    );
  }
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return Result.fail(
      new BaselineError({
        operation: "validate",
        reason: `baseline name \`${name}\` may only contain ASCII letters, digits, \`-\`, \`_\`, and \`.\``,
      }),
    );
  }
  return Result.succeed(name);
};

export const markStaleBaselines = (
  baselines: ReadonlyArray<BaselineInfo>,
  installedIosVersions: ReadonlyArray<string>,
  installedAndroidApis: ReadonlyArray<string>,
): Array<BaselineInfo> => {
  const iosSet = new Set(installedIosVersions);
  const androidSet = new Set(installedAndroidApis);
  return baselines.map((b) => {
    if (b.stale || b.os.length === 0) return b;
    if (b.platform === "ios" && iosSet.size > 0 && !iosSet.has(b.os)) {
      return {
        ...b,
        stale: true,
        reason: `iOS runtime ${b.os} is no longer installed`,
      };
    }
    if (b.platform === "android" && androidSet.size > 0 && !androidSet.has(b.os)) {
      return {
        ...b,
        stale: true,
        reason: `Android runtime ${b.os} is no longer installed`,
      };
    }
    return b;
  });
};

const isDirectory = Effect.fnUntraced(function* (dirPath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(dirPath).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
});

export const listBaselines = Effect.fn("Baselines.listBaselines")(function* (paths: LocalPaths) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* isDirectory(paths.baselinesDir))) {
    return [] as Array<BaselineInfo>;
  }
  const entries = yield* fs.readDirectory(paths.baselinesDir).pipe(
    Effect.mapError(
      (cause) =>
        new BaselineError({
          operation: "list",
          reason: `failed to read baselines directory ${paths.baselinesDir}`,
          cause,
        }),
    ),
  );
  const out: Array<BaselineInfo> = [];
  for (const entry of entries) {
    const dir = path.join(paths.baselinesDir, entry);
    if (!(yield* isDirectory(dir))) continue;
    const raw = yield* fs
      .readFileString(path.join(dir, "meta.json"))
      .pipe(Effect.orElseSucceed(() => undefined));
    if (raw === undefined) continue;
    const parsed = decodeBaselineInfoJson(raw);
    if (Result.isSuccess(parsed)) {
      out.push(parsed.success);
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
});

const runCp = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make("/bin/cp", args, {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      const code = yield* handle.exitCode;
      return Number(code) === 0;
    }),
  ).pipe(Effect.orElseSucceed(() => false));
});

export interface SaveBaselineInput {
  readonly name: string;
  readonly platform: Platform;
  readonly deviceId: string;
  readonly model: string;
  readonly os: string;
}

export const saveBaseline = Effect.fn("Baselines.saveBaseline")(function* (
  paths: LocalPaths,
  input: SaveBaselineInput,
) {
  const valid = validateBaselineName(input.name);
  if (Result.isFailure(valid)) return yield* valid.failure;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const dir = path.join(paths.baselinesDir, valid.success);
  yield* fs
    .makeDirectory(dir, { recursive: true })
    .pipe(
      Effect.mapError(
        (cause) =>
          new BaselineError({ operation: "save", reason: `failed to create ${dir}`, cause }),
      ),
    );

  if (input.platform === "ios") {
    const udid = input.deviceId.startsWith("ios-sim-")
      ? input.deviceId.slice("ios-sim-".length)
      : input.deviceId;
    const home = nonEmptyTrimmed(env.HOME) ?? nonEmptyTrimmed(homeDir);
    const candidates = [
      path.join(paths.iosSet, udid, "data"),
      ...(home !== undefined
        ? [path.join(home, "Library", "Developer", "CoreSimulator", "Devices", udid, "data")]
        : []),
    ];
    let src: string | undefined;
    for (const candidate of candidates) {
      if (yield* isDirectory(candidate)) {
        src = candidate;
        break;
      }
    }
    if (src !== undefined) {
      const dst = path.join(dir, "data");
      yield* fs.remove(dst, { recursive: true, force: true }).pipe(Effect.ignore);
      const fastOk = yield* runCp(["-cR", src, dst]);
      if (!fastOk) {
        yield* runCp(["-R", src, dst]);
      }
    }
  }

  const nowMs = yield* Clock.currentTimeMillis;
  const info: BaselineInfo = {
    name: valid.success,
    platform: input.platform,
    model: input.model,
    os: input.os,
    created_at: Math.floor(nowMs / 1000),
    stale: false,
  };

  yield* ConfigStore.writeFileAtomic(path.join(dir, "meta.json"), formatBaselineJson(info)).pipe(
    Effect.mapError(
      (cause) =>
        new BaselineError({
          operation: "save",
          reason: `failed to write baseline metadata for ${valid.success}`,
          cause,
        }),
    ),
  );
  return info;
});

export const removeBaseline = Effect.fn("Baselines.removeBaseline")(function* (
  paths: LocalPaths,
  name: string,
) {
  const valid = validateBaselineName(name);
  if (Result.isFailure(valid)) return yield* valid.failure;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(paths.baselinesDir, valid.success);
  const exists = yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return false;

  yield* fs.remove(dir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new BaselineError({
          operation: "remove",
          reason: `failed to remove baseline ${valid.success}`,
          cause,
        }),
    ),
  );
  return true;
});
