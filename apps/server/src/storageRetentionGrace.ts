import { STORAGE_RETENTION_GRACE_DAYS, type StorageCleanupSettings } from "@onicode/contracts";
import { writeFileStringAtomically } from "@onicode/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const DAY_MS = 86_400_000;
export const STORAGE_RETENTION_GRACE_FILE = "storage-retention-grace.json";

const GraceFileSchema = Schema.fromJsonString(
  Schema.Struct({
    graceUntil: Schema.String,
  }),
);
const decodeGraceFile = Schema.decodeUnknownEffect(GraceFileSchema);
const encodeGraceFile = Schema.encodeEffect(GraceFileSchema);

interface StorageRetentionGraceState {
  readonly active: boolean;
  readonly graceUntil: string | undefined;
}

/**
 * Resolves whether the one-time 7-day grace window is active. Explicit `null` on
 * `defaultsGraceUntil` disables the delay; an absent setting uses a per-machine marker.
 */
export const resolveStorageRetentionGrace = Effect.fn("StorageRetentionGrace.resolve")(
  function* (input: {
    readonly stateDir: string;
    readonly settings: Pick<StorageCleanupSettings, "defaultsGraceUntil">;
    readonly now: number;
    readonly initializeIfMissing: boolean;
  }): Effect.fn.Return<StorageRetentionGraceState, never, FileSystem.FileSystem | Path.Path> {
    if (input.settings.defaultsGraceUntil === null) {
      return { active: false, graceUntil: undefined };
    }
    if (typeof input.settings.defaultsGraceUntil === "string") {
      const ms = Date.parse(input.settings.defaultsGraceUntil);
      if (Number.isFinite(ms)) {
        return { active: input.now < ms, graceUntil: input.settings.defaultsGraceUntil };
      }
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const gracePath = path.join(input.stateDir, STORAGE_RETENTION_GRACE_FILE);
    const existing = yield* fs
      .readFileString(gracePath)
      .pipe(Effect.flatMap(decodeGraceFile), Effect.option);
    if (existing._tag === "Some") {
      const ms = Date.parse(existing.value.graceUntil);
      if (Number.isFinite(ms)) {
        return { active: input.now < ms, graceUntil: existing.value.graceUntil };
      }
    }
    const graceUntil = DateTime.formatIso(
      DateTime.makeUnsafe(input.now + STORAGE_RETENTION_GRACE_DAYS * DAY_MS),
    );
    if (input.initializeIfMissing) {
      const encoded = yield* encodeGraceFile({ graceUntil }).pipe(Effect.option);
      if (encoded._tag === "Some") {
        yield* writeFileStringAtomically({
          filePath: gracePath,
          contents: `${encoded.value}\n`,
        }).pipe(Effect.ignore);
      }
    }
    return { active: true, graceUntil };
  },
);
