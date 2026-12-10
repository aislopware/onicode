import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ObuPaths from "./ObuPaths.ts";
import * as SecureFs from "./SecureFs.ts";

export const GlStage = Schema.Literals(["gl-egl", "gl", "swiftshader"]);
export type GlStage = typeof GlStage.Type;
const isGlStage = Schema.is(GlStage);

/** Software GL is re-probed after a week, so a host that gained a GPU gets it back. */
export const SOFTWARE_GL_TTL_SECS = 7 * 86_400;
/** An unchanged record is rewritten at most once a day. */
const REFRESH_SECS = 86_400;

const Seconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** `knowledge/host_launch.json`: the GL stage that worked for this Chrome binary and display mode. */
const HostLaunchRecord = Schema.Struct({
  chrome_path: Schema.String,
  chrome_mtime: Seconds,
  headful: Schema.Boolean,
  gl_stage: Schema.String,
  hardware: Schema.Boolean,
  renderer: Schema.optionalKey(Schema.String),
  updated_at: Seconds,
});
type HostLaunchRecord = typeof HostLaunchRecord.Type;

export interface CachedGlStage {
  readonly stage: GlStage;
  readonly hardware: boolean;
  readonly renderer?: string;
}

const decodeRecord = Schema.decodeEffect(Schema.fromJsonString(HostLaunchRecord));
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(HostLaunchRecord, { space: 2 }));

export interface LaunchKey {
  readonly chromePath: string;
  /** The binary's mtime in seconds: an upgrade invalidates what was learned. */
  readonly chromeMtime: number;
  readonly headful: boolean;
}

const cachedFrom = (
  record: HostLaunchRecord,
  key: LaunchKey,
  nowSecs: number,
): CachedGlStage | undefined => {
  if (
    record.chrome_path !== key.chromePath ||
    record.chrome_mtime !== key.chromeMtime ||
    record.headful !== key.headful
  ) {
    return undefined;
  }
  if (!record.hardware && Math.max(0, nowSecs - record.updated_at) >= SOFTWARE_GL_TTL_SECS)
    return undefined;
  if (!isGlStage(record.gl_stage)) return undefined;
  return {
    stage: record.gl_stage,
    hardware: record.hardware,
    ...(record.renderer === undefined ? {} : { renderer: record.renderer }),
  };
};

export const preferredFrom = (
  record: HostLaunchRecord,
  key: LaunchKey,
  nowSecs: number,
): GlStage | undefined => cachedFrom(record, key, nowSecs)?.stage;

/**
 * Remembers the GL stage that worked on this host, saving the 3–12 s of failed relaunches on VMs
 * and odd GPU stacks.
 */
export class HostLaunchMemory extends Context.Service<
  HostLaunchMemory,
  {
    readonly preferred: (key: LaunchKey) => Effect.Effect<GlStage | undefined>;
    readonly lookup: (key: LaunchKey) => Effect.Effect<CachedGlStage | undefined>;
    readonly record: (
      key: LaunchKey,
      stage: GlStage,
      hardware: boolean,
      renderer?: string,
    ) => Effect.Effect<void>;
    /** The binary's mtime in whole seconds, 0 when it cannot be read. */
    readonly chromeMtime: (chromePath: string) => Effect.Effect<number>;
  }
>()("@onicode/obu-core/core/HostLaunchMemory") {}

const make = Effect.gen(function* () {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = paths.hostLaunchFile;
  const nowSecs = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));

  /** The stored record; a corrupt one is removed. */
  const load = Effect.gen(function* () {
    const bytes = yield* Effect.result(fs.readFileNoFollow(file));
    if (Result.isFailure(bytes)) return undefined;
    const decoded = yield* Effect.result(decodeRecord(new TextDecoder().decode(bytes.success)));
    if (Result.isSuccess(decoded)) return decoded.success;
    yield* fs.remove(file).pipe(Effect.ignore);
    return undefined;
  });

  const lookup = Effect.fn("HostLaunchMemory.lookup")(function* (key: LaunchKey) {
    const record = yield* load;
    return record === undefined ? undefined : cachedFrom(record, key, yield* nowSecs);
  });

  const preferred = Effect.fn("HostLaunchMemory.preferred")(function* (key: LaunchKey) {
    const hit = yield* lookup(key);
    return hit?.stage;
  });

  const record = Effect.fn("HostLaunchMemory.record")(function* (
    key: LaunchKey,
    stage: GlStage,
    hardware: boolean,
    renderer?: string,
  ) {
    const now = yield* nowSecs;
    const current = yield* load;
    if (
      current !== undefined &&
      current.chrome_path === key.chromePath &&
      current.chrome_mtime === key.chromeMtime &&
      current.headful === key.headful &&
      current.gl_stage === stage &&
      current.hardware === hardware &&
      (renderer === undefined || current.renderer === renderer) &&
      Math.max(0, now - current.updated_at) < REFRESH_SECS
    ) {
      return;
    }
    const next: HostLaunchRecord = {
      chrome_path: key.chromePath,
      chrome_mtime: key.chromeMtime,
      headful: key.headful,
      gl_stage: stage,
      hardware,
      ...(renderer === undefined ? {} : { renderer }),
      updated_at: now,
    };
    yield* fs.createDirAll(paths.knowledge).pipe(Effect.ignore);
    yield* encodeRecord(next).pipe(
      Effect.flatMap((text) => fs.writeFile(file, text)),
      Effect.catch((error) =>
        Effect.logWarning("[knowledge] could not save host_launch.json", error.message),
      ),
    );
  });

  const chromeMtime = Effect.fn("HostLaunchMemory.chromeMtime")(function* (chromePath: string) {
    const stat = yield* fs.stat(chromePath).pipe(Effect.orElseSucceed(() => undefined));
    return stat === undefined ? 0 : Math.floor(stat.mtimeMs / 1000);
  });

  return HostLaunchMemory.of({ preferred, lookup, record, chromeMtime });
});

export const layer = Layer.effect(HostLaunchMemory, make);
