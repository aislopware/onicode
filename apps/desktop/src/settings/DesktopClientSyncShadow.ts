import { fromLenientJson } from "@onicode/shared/schemaJson";
import { resolveSymlinkTarget } from "@onicode/shared/symlink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

export const DesktopClientSyncShadowEntrySchema = Schema.Struct({
  hlcWall: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  hlcCnt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  valueHash: Schema.String,
});

export const DesktopClientSyncShadowSchema = Schema.Struct({
  version: Schema.Literal(1),
  profileId: Schema.NullOr(Schema.String),
  keys: Schema.Record(Schema.String, DesktopClientSyncShadowEntrySchema),
});
export type DesktopClientSyncShadowDocument = typeof DesktopClientSyncShadowSchema.Type;

const ClientSyncShadowJson = fromLenientJson(DesktopClientSyncShadowSchema);
const decodeShadowJson = Schema.decodeEffect(ClientSyncShadowJson);
const encodeShadowJson = Schema.encodeEffect(ClientSyncShadowJson);

const CLIENT_SYNC_SHADOW_FILENAME = "client-sync-shadow.json";

export const readClientSyncShadow = Effect.fn("desktop.clientSyncShadow.read")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const shadowPath = environment.path.join(environment.stateDir, CLIENT_SYNC_SHADOW_FILENAME);
  const raw = yield* fileSystem.readFileString(shadowPath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  if (Option.isNone(raw)) return null;
  return yield* decodeShadowJson(raw.value).pipe(Effect.orElseSucceed(() => null));
});

export const writeClientSyncShadow = Effect.fn("desktop.clientSyncShadow.write")(function* (
  shadow: DesktopClientSyncShadowDocument,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shadowPath = path.join(environment.stateDir, CLIENT_SYNC_SHADOW_FILENAME);
  const targetPath = yield* resolveSymlinkTarget(shadowPath).pipe(
    Effect.orElseSucceed(() => shadowPath),
  );
  const directory = path.dirname(targetPath);
  const random = yield* SecureRandom.SecureRandom;
  const suffix = (yield* random.uuidV4()).replace(/-/g, "");
  const tempPath = `${targetPath}.${process.pid}.${suffix}.tmp`;
  const encoded = yield* encodeShadowJson(shadow);
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  yield* Effect.gen(function* () {
    yield* fileSystem.writeFileString(tempPath, `${encoded}\n`);
    yield* fileSystem.rename(tempPath, targetPath);
  }).pipe(Effect.ensuring(fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)));
});
