// oxlint-disable effecttsgo/node-builtin-import -- Ref snapshot files are addressed under the platform paths directory.
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ObuPaths from "../core/ObuPaths.ts";
import * as SecureFs from "../core/SecureFs.ts";
import { type RefSnapshot, type RefTable, samePageUrl, snapshotFloor } from "./refs.ts";

const TARGET_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const STALE_REF_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const RefSnapshotSchema = Schema.Struct({
  url: Schema.String,
  generation: Schema.optionalKey(Schema.Int),
  nextRef: Schema.optionalKey(Schema.Int),
  map: Schema.Record(Schema.String, Schema.String),
});

const decodeRefSnapshot = Schema.decodeEffect(Schema.fromJsonString(RefSnapshotSchema));
const encodeRefSnapshot = Schema.encodeEffect(Schema.fromJsonString(RefSnapshotSchema));

export const isValidTargetId = (targetId: string): boolean =>
  TARGET_ID_PATTERN.test(targetId) && !targetId.startsWith(".");

export const refFilePath = (refsDir: string, targetId: string): string | undefined => {
  if (!isValidTargetId(targetId)) return undefined;
  return NodePath.join(refsDir, `${targetId}.json`);
};

export const snapshotDigest = (snapshot: RefSnapshot): string => {
  const keys = Object.keys(snapshot.map).sort();
  let acc = `${snapshot.url}\u0000${snapshot.nextRef}`;
  for (const key of keys) {
    acc += `\u0000${key}=${snapshot.map[key] ?? ""}`;
  }
  return acc;
};

export const loadRefSnapshot = Effect.fn("RefStore.load")(function* (targetId: string) {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = refFilePath(paths.refs, targetId);
  if (file === undefined) return undefined;

  const bytes = yield* Effect.result(fs.readFileNoFollow(file));
  if (Result.isFailure(bytes)) return undefined;

  const decoded = yield* Effect.result(decodeRefSnapshot(new TextDecoder().decode(bytes.success)));
  if (Result.isFailure(decoded)) return undefined;

  const raw = decoded.success;
  const snapshot: RefSnapshot = {
    url: raw.url,
    generation: raw.generation ?? 0,
    nextRef: raw.nextRef ?? 1,
    map: raw.map,
  };
  return {
    ...snapshot,
    nextRef: Math.max(snapshot.nextRef, snapshotFloor(snapshot)),
  };
});

export const saveRefSnapshot = Effect.fn("RefStore.save")(function* (
  targetId: string,
  snapshot: RefSnapshot,
) {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = refFilePath(paths.refs, targetId);
  if (file === undefined) return false;

  const encoded = yield* Effect.result(
    encodeRefSnapshot({
      url: snapshot.url,
      generation: snapshot.generation,
      nextRef: snapshot.nextRef,
      map: { ...snapshot.map },
    }),
  );
  if (Result.isFailure(encoded)) return false;

  yield* fs.createDirAll(paths.refs).pipe(Effect.ignore);
  const written = yield* Effect.result(fs.writeFile(file, encoded.success));
  return Result.isSuccess(written);
});

export const forgetRefSnapshot = Effect.fn("RefStore.forget")(function* (targetId: string) {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = refFilePath(paths.refs, targetId);
  if (file === undefined) return;
  yield* fs.remove(file).pipe(Effect.ignore);
});

export const stampRefFile = Effect.fn("RefStore.stamp")(function* (targetId: string) {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const file = refFilePath(paths.refs, targetId);
  if (file === undefined) return undefined;
  const stat = yield* fs.lstat(file).pipe(Effect.orElseSucceed(() => undefined));
  return stat?.mtimeMs;
});

export const writtenMeanwhile = Effect.fn("RefStore.writtenMeanwhile")(function* (
  targetId: string,
  previousStampMs: number | undefined,
) {
  const current = yield* stampRefFile(targetId);
  if (current === undefined) return false;
  return previousStampMs === undefined || current !== previousStampMs;
});

export const pruneStaleRefs = Effect.fn("RefStore.pruneStale")(function* (
  maxAgeMs: number = STALE_REF_AGE_MS,
) {
  const paths = yield* ObuPaths.ObuPaths;
  const fs = yield* SecureFs.SecureFs;
  const entries = yield* fs.readDir(paths.refs).pipe(Effect.orElseSucceed(() => []));
  const nowMs = yield* Clock.currentTimeMillis;
  let removed = 0;

  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const full = NodePath.join(paths.refs, name);
    const stat = yield* fs.lstat(full).pipe(Effect.orElseSucceed(() => undefined));
    if (stat === undefined || !stat.isFile) continue;
    if (nowMs - stat.mtimeMs > maxAgeMs) {
      yield* fs.remove(full).pipe(Effect.ignore);
      removed += 1;
    }
  }
  return removed;
});

export const resumeRefs = Effect.fn("RefStore.resumeRefs")(function* (
  targetId: string | undefined,
  currentUrl: string,
  table: RefTable,
) {
  if (targetId === undefined || !isValidTargetId(targetId)) return false;
  const snapshot = yield* loadRefSnapshot(targetId);
  if (snapshot === undefined) return false;
  if (currentUrl.length > 0 && snapshot.url.length > 0 && !samePageUrl(snapshot.url, currentUrl)) {
    return false;
  }
  table.restoreSnapshot(snapshot);
  return true;
});
