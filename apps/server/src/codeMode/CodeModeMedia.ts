// oxlint-disable effecttsgo/node-builtin-import -- hashes image bytes synchronously and hardlinks validated media into attachments.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import {
  type ExecId,
  ImageRef,
  oniError,
  type OniError,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type RunCodeImage,
  type ThreadId,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { validateImageBytes } from "@onicode/shared/imageValidation";
import { createAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import { codeModeThreadDirs, legacyCodeModeThreadDirs } from "./codeModePaths.ts";

const IMAGE_BYTES_MAX = 4 * 1024 * 1024;
/** Per message, as `chatAttachment.ts` limits a turn's images. */
const ATTACHED_TOTAL_MAX_BYTES = 80 * 1024 * 1024;
const MEDIA_TTL_MS = 60 * 60 * 1000;
const MEDIA_THREAD_MAX_BYTES = 256 * 1024 * 1024;
const SWEEP_MIN_INTERVAL_MS = 60 * 1000;
const SWEEP_EVERY_WRITES = 32;

export type MediaMimeType = "image/png" | "image/jpeg" | "image/webp";
type MediaExt = "png" | "jpeg" | "webp";

const EXT_MIME: Readonly<Record<MediaExt, MediaMimeType>> = {
  png: "image/png",
  jpeg: "image/jpeg",
  webp: "image/webp",
};
const MIME_EXT: Readonly<Record<string, MediaExt>> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/webp": "webp",
};

export interface MediaSlot {
  readonly slotId: string;
  readonly threadId: ThreadId;
  readonly execId: ExecId;
  /** Absolute, under the thread's media dir; the file is not written yet. */
  readonly path: string;
  readonly mimeType: MediaMimeType;
}

const REF_ID = /^img-[0-9a-f-]{36}$/;

/** What `image()` sends: a ref, an absolute path the preload resolved, or bytes. */
export const ImageSource = Schema.Union([
  ImageRef,
  Schema.Struct({ path: Schema.String }),
  Schema.Struct({ base64: Schema.String }),
]);
export type ImageSource = typeof ImageSource.Type;

const isMediaMimeType = (mimeType: string): mimeType is MediaMimeType =>
  mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/webp";

/** Width and height from a PNG, JPEG or WebP header. */
export const imageDimensions = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | undefined => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < bytes.length) {
      if (bytes[offset] !== 0xff) return undefined;
      const marker = bytes[offset + 1]!;
      // T.81 B.1.1.2: fill bytes may pad any marker, and standalone markers carry no length.
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd9) return undefined;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        offset += 2;
        continue;
      }
      if (offset + 9 >= bytes.length) return undefined;
      const length = view.getUint16(offset + 2);
      if (length < 2) return undefined;
      const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isFrame) return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
      offset += 2 + length;
    }
    return undefined;
  }
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes.length >= 30 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    const chunk = ascii(12, 16);
    if (chunk === "VP8 ") {
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    if (chunk === "VP8L") {
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") {
      const read24 = (at: number) => bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16);
      return { width: read24(24) + 1, height: read24(27) + 1 };
    }
  }
  return undefined;
};

const tooLarge = (message: string, data?: unknown) =>
  oniError("result_too_large", message, {
    reason: "image_too_large",
    ...(data === undefined ? {} : { data }),
  });

export class CodeModeMedia extends Context.Service<
  CodeModeMedia,
  {
    /** When the scope closes, a slot `ingestFile` never took has its file deleted. */
    readonly allocateSlot: (
      ctx: ExecContext,
      ext: MediaExt,
    ) => Effect.Effect<MediaSlot, OniError, Scope.Scope>;
    readonly ingestFile: (slot: MediaSlot) => Effect.Effect<ImageRef, OniError>;
    readonly ingestBytes: (
      ctx: ExecContext,
      bytes: Uint8Array,
      mimeType: string,
    ) => Effect.Effect<ImageRef, OniError>;
    /** A path or bytes become a stored image; a ref passes through. */
    readonly refOf: (ctx: ExecContext, source: ImageSource) => Effect.Effect<ImageRef, OniError>;
    readonly bytes: (ctx: ExecContext, ref: ImageRef) => Effect.Effect<Uint8Array, OniError>;
    /** `image(ref)`: makes the image a thread attachment, under the per-message limits. */
    readonly attach: (ctx: ExecContext, ref: ImageRef) => Effect.Effect<RunCodeImage, OniError>;
    /** The images the exec attached, in order; the exec's pins are dropped. */
    readonly finish: (execId: ExecId) => Effect.Effect<ReadonlyArray<RunCodeImage>>;
    /** The attached image's bytes, for a result that sends it inline. */
    readonly attachedBytes: (image: RunCodeImage) => Effect.Effect<Uint8Array, OniError>;
    /** Where an attached image lives, for agy to read one too large to send inline. */
    readonly attachedPath: (image: RunCodeImage) => string;
    readonly cleanupThread: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeMedia") {}

interface ValidatedMediaEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mimeType: MediaMimeType;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
}

const matchesValidatedStat = (
  stat: NodeFS.Stats,
  expected: Pick<ValidatedMediaEntry, "bytes" | "dev" | "ino" | "mtimeMs">,
) =>
  !stat.isSymbolicLink() &&
  stat.isFile() &&
  stat.size === expected.bytes &&
  stat.dev === expected.dev &&
  stat.ino === expected.ino &&
  stat.mtimeMs === expected.mtimeMs;

interface ExecMedia {
  readonly pinned: Set<string>;
  readonly validatedRefs: Map<string, ValidatedMediaEntry>;
  readonly attached: Array<RunCodeImage>;
  /** Counts attaches still writing, so concurrent ones see each other against the caps. */
  attaching: number;
  attachedBytes: number;
}

const errnoCode = (error: unknown): string | undefined =>
  error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const execs = new Map<ExecId, ExecMedia>();
  const sweepState = new Map<string, { lastAt: number; writesSince: number }>();
  const dirOf = (threadId: ThreadId) => codeModeThreadDirs(config.stateDir, threadId).media;
  const legacyDirOf = (threadId: ThreadId) =>
    legacyCodeModeThreadDirs(config.stateDir, threadId).media;
  const execMedia = (execId: ExecId) => {
    let entry = execs.get(execId);
    if (entry === undefined) {
      entry = {
        pinned: new Set(),
        validatedRefs: new Map(),
        attached: [],
        attaching: 0,
        attachedBytes: 0,
      };
      execs.set(execId, entry);
    }
    return entry;
  };
  /** Where the attachment store serves an image attachment from (`attachmentRelativePath`). */
  const attachmentFile = (attachmentId: string, mimeType: string) =>
    path.join(config.attachmentsDir, `${attachmentId}${inferImageExtension({ mimeType })}`);
  const pinnedFiles = () => new Set([...execs.values()].flatMap((entry) => [...entry.pinned]));

  const ioFailed = (cause: unknown) =>
    oniError("internal", "The image store could not be used.", { data: { cause: String(cause) } });

  /** TTL, then LRU, over the thread's unpinned files. */
  const sweep = Effect.fnUntraced(function* (dir: string, now: number) {
    const pinned = pinnedFiles();
    const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    const files = yield* Effect.forEach(names, (name) =>
      fs.stat(path.join(dir, name)).pipe(
        Effect.map((info) => ({
          file: path.join(dir, name),
          size: Number(info.size),
          mtime: Option.match(info.mtime, { onNone: () => 0, onSome: (date) => date.getTime() }),
        })),
        Effect.orElseSucceed(() => undefined),
      ),
    );
    const live = files
      .filter((file) => file !== undefined && !pinned.has(file.file))
      .sort((a, b) => a!.mtime - b!.mtime) as Array<{ file: string; size: number; mtime: number }>;
    let total = live.reduce((sum, file) => sum + file.size, 0);
    for (const file of live) {
      if (now - file.mtime <= MEDIA_TTL_MS && total <= MEDIA_THREAD_MAX_BYTES) continue;
      yield* fs.remove(file.file, { force: true }).pipe(Effect.ignore);
      total -= file.size;
    }
  });

  // Untraced: throttles per-thread directory scans across burst screenshot writes.
  const maybeSweep = Effect.fnUntraced(function* (dir: string, now: number) {
    const state = sweepState.get(dir);
    if (
      state !== undefined &&
      now - state.lastAt < SWEEP_MIN_INTERVAL_MS &&
      state.writesSince + 1 < SWEEP_EVERY_WRITES
    ) {
      state.writesSince += 1;
      return;
    }
    sweepState.set(dir, { lastAt: now, writesSince: 0 });
    yield* sweep(dir, now);
  });

  const linkOrCopyFile = (
    srcPath: string,
    destPath: string,
    expected: Pick<ValidatedMediaEntry, "bytes" | "dev" | "ino" | "mtimeMs">,
  ) =>
    Effect.tryPromise({
      try: async () => {
        const verifyLinked = async () => {
          const linkedStat = await NodeFS.promises.lstat(destPath);
          if (!matchesValidatedStat(linkedStat, expected)) {
            await NodeFS.promises.rm(destPath, { force: true }).catch(() => undefined);
            return "mismatch" as const;
          }
          return "linked" as const;
        };
        try {
          await NodeFS.promises.link(srcPath, destPath);
          return await verifyLinked();
        } catch (cause) {
          const code = errnoCode(cause);
          if (code === "EEXIST") {
            await NodeFS.promises.rm(destPath, { force: true }).catch(() => undefined);
            try {
              await NodeFS.promises.link(srcPath, destPath);
              return await verifyLinked();
            } catch {
              return "copy" as const;
            }
          }
          if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EMLINK") {
            return "copy" as const;
          }
          throw cause;
        }
      },
      catch: ioFailed,
    }).pipe(
      Effect.flatMap((outcome) => {
        if (outcome === "linked") return Effect.succeed(true);
        if (outcome === "mismatch") return Effect.succeed(false);
        return Effect.tryPromise({
          try: () => NodeFS.promises.lstat(srcPath),
          catch: ioFailed,
        }).pipe(
          Effect.flatMap((srcStat) =>
            matchesValidatedStat(srcStat, expected)
              ? fs.copyFile(srcPath, destPath).pipe(Effect.mapError(ioFailed), Effect.as(true))
              : Effect.succeed(false),
          ),
        );
      }),
    );

  // Untraced: called inside traced CodeModeMedia.* operations.
  const validateCodeModeImage = Effect.fnUntraced(function* (
    bytes: Uint8Array,
    fallbackMimeType?: MediaMimeType,
  ) {
    const validated = validateImageBytes(bytes);
    if (!validated.ok) {
      yield* FeatureMetrics.count(FeatureMetrics.mediaImageRejections, {
        stage: "code_mode",
        format: FeatureMetrics.imageFormatLabel(validated.mimeType ?? fallbackMimeType),
      });
      const mimeType = validated.mimeType ?? fallbackMimeType;
      const message =
        mimeType !== undefined && isMediaMimeType(mimeType)
          ? `The image is not a valid ${mimeType} (${bytes.byteLength} bytes): ${validated.detail}.`
          : `image() shows a PNG, JPEG or WebP (${bytes.byteLength} bytes: ${validated.detail}).`;
      return yield* oniError("invalid_arguments", message, {
        reason: "decode_failed",
        data: {
          ...(mimeType === undefined ? {} : { mimeType }),
          bytes: bytes.byteLength,
          detail: validated.detail,
        },
      });
    }
    if (!isMediaMimeType(validated.mimeType)) {
      yield* FeatureMetrics.count(FeatureMetrics.mediaImageRejections, {
        stage: "code_mode",
        format: FeatureMetrics.imageFormatLabel(validated.mimeType),
      });
      return yield* oniError(
        "invalid_arguments",
        `image() shows a PNG, JPEG or WebP (got ${validated.mimeType}, ${bytes.byteLength} bytes).`,
        {
          reason: "decode_failed",
          data: { mimeType: validated.mimeType, bytes: bytes.byteLength },
        },
      );
    }
    return {
      mimeType: validated.mimeType,
      width: validated.width,
      height: validated.height,
    };
  });

  const makeRef = (
    id: string,
    bytes: Uint8Array,
    validated: {
      readonly mimeType: MediaMimeType;
      readonly width: number;
      readonly height: number;
    },
  ): ImageRef => ({
    id,
    mimeType: validated.mimeType,
    width: validated.width,
    height: validated.height,
    bytes: bytes.byteLength,
    sha256: NodeCrypto.createHash("sha256").update(bytes).digest("hex"),
  });

  const fileOf = (dir: string, ref: Pick<ImageRef, "id" | "mimeType">) => {
    const ext = MIME_EXT[ref.mimeType];
    if (!REF_ID.test(ref.id) || ext === undefined) return undefined;
    return path.join(dir, `${ref.id}.${ext}`);
  };

  const readRef = Effect.fnUntraced(function* (ctx: ExecContext, ref: ImageRef) {
    const file = fileOf(dirOf(ctx.threadId), ref);
    const legacyFile = fileOf(legacyDirOf(ctx.threadId), ref);
    if (file === undefined || legacyFile === undefined) {
      return yield* oniError("invalid_arguments", "That is not an image reference.", {
        reason: "decode_failed",
      });
    }
    return yield* fs.readFile(file).pipe(
      Effect.catch(() => fs.readFile(legacyFile)),
      Effect.mapError(() =>
        oniError("not_found", "The image expired; take it again.", { data: { id: ref.id } }),
      ),
    );
  });

  // Untraced: internal helper inside traced ingest/refOf operations.
  const pinValidated = Effect.fnUntraced(function* (
    ctx: Pick<ExecContext, "threadId" | "execId">,
    file: string,
    id: string,
    bytes: Uint8Array,
    validated: {
      readonly mimeType: MediaMimeType;
      readonly width: number;
      readonly height: number;
    },
  ) {
    const stat = yield* Effect.tryPromise({
      try: () => NodeFS.promises.lstat(file),
      catch: ioFailed,
    }).pipe(Effect.option);
    const ref = makeRef(id, bytes, validated);
    const entry = execMedia(ctx.execId);
    entry.pinned.add(file);
    if (
      Option.isSome(stat) &&
      !stat.value.isSymbolicLink() &&
      stat.value.isFile() &&
      stat.value.size === ref.bytes
    ) {
      entry.validatedRefs.set(`${ref.id}:${ref.sha256}`, {
        path: file,
        bytes: ref.bytes,
        sha256: ref.sha256,
        mimeType: validated.mimeType,
        dev: stat.value.dev,
        ino: stat.value.ino,
        mtimeMs: stat.value.mtimeMs,
      });
    }
    yield* maybeSweep(dirOf(ctx.threadId), yield* Clock.currentTimeMillis);
    return ref;
  });

  // Untraced: internal helper inside traced ingestBytes/refOf operations.
  const writeValidatedBytes = Effect.fnUntraced(function* (
    ctx: ExecContext,
    bytes: Uint8Array,
    validated: {
      readonly mimeType: MediaMimeType;
      readonly width: number;
      readonly height: number;
    },
  ) {
    const ext = MIME_EXT[validated.mimeType]!;
    const dir = dirOf(ctx.threadId);
    const id = `img-${NodeCrypto.randomUUID()}`;
    const file = path.join(dir, `${id}.${ext}`);
    yield* fs
      .makeDirectory(dir, { recursive: true })
      .pipe(Effect.andThen(fs.writeFile(file, bytes)), Effect.mapError(ioFailed));
    return yield* pinValidated(ctx, file, id, bytes, validated);
  });

  const ingestBytes = Effect.fn("CodeModeMedia.ingestBytes")(function* (
    ctx: ExecContext,
    bytes: Uint8Array,
    mimeType: string,
  ) {
    const ext = MIME_EXT[mimeType];
    if (ext === undefined) {
      return yield* oniError("invalid_arguments", `${mimeType} is not a supported image type.`);
    }
    if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      return yield* tooLarge("The image is larger than a message may carry.", {
        bytes: bytes.byteLength,
      });
    }
    const validated = yield* validateCodeModeImage(bytes, EXT_MIME[ext]);
    return yield* writeValidatedBytes(ctx, bytes, validated);
  });

  return CodeModeMedia.of({
    allocateSlot: Effect.fn("CodeModeMedia.allocateSlot")(function* (ctx, ext) {
      const dir = dirOf(ctx.threadId);
      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(ioFailed));
      const slotId = `img-${NodeCrypto.randomUUID()}`;
      const slot: MediaSlot = {
        slotId,
        threadId: ctx.threadId,
        execId: ctx.execId,
        path: path.join(dir, `${slotId}.${ext}`),
        mimeType: EXT_MIME[ext],
      };
      yield* Effect.addFinalizer(() =>
        execs.get(ctx.execId)?.pinned.has(slot.path) === true
          ? Effect.void
          : fs.remove(slot.path, { force: true }).pipe(Effect.ignore),
      );
      return slot;
    }),
    ingestFile: Effect.fn("CodeModeMedia.ingestFile")(function* (slot) {
      const info = yield* fs.stat(slot.path).pipe(Effect.mapError(ioFailed));
      if (Number(info.size) > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        return yield* tooLarge("The image is larger than a message may carry.", {
          bytes: Number(info.size),
        });
      }
      const bytes = yield* fs.readFile(slot.path).pipe(Effect.mapError(ioFailed));
      if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        return yield* tooLarge("The image is larger than a message may carry.", {
          bytes: bytes.byteLength,
        });
      }
      const validated = yield* validateCodeModeImage(bytes, slot.mimeType);
      let file = slot.path;
      if (validated.mimeType !== slot.mimeType) {
        file = path.join(dirOf(slot.threadId), `${slot.slotId}.${MIME_EXT[validated.mimeType]!}`);
        yield* fs.rename(slot.path, file).pipe(Effect.mapError(ioFailed));
      }
      return yield* pinValidated(slot, file, slot.slotId, bytes, validated);
    }),
    ingestBytes,
    refOf: Effect.fn("CodeModeMedia.refOf")(function* (ctx, source) {
      if ("id" in source) return source;
      const bytes =
        "base64" in source
          ? Buffer.from(source.base64, "base64")
          : yield* fs.stat(source.path).pipe(
              Effect.mapError(() =>
                oniError("not_found", `No image at ${source.path}.`, { reason: "not_found" }),
              ),
              Effect.flatMap((info) =>
                Number(info.size) > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
                  ? tooLarge("The image is larger than a message may carry.", {
                      bytes: Number(info.size),
                    })
                  : fs.readFile(source.path).pipe(Effect.mapError(ioFailed)),
              ),
            );
      if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        return yield* tooLarge("The image is larger than a message may carry.", {
          bytes: bytes.byteLength,
        });
      }
      const validated = yield* validateCodeModeImage(bytes);
      return yield* writeValidatedBytes(ctx, bytes, validated);
    }),
    bytes: Effect.fn("CodeModeMedia.bytes")(function* (ctx, ref) {
      if (ref.bytes > IMAGE_BYTES_MAX) {
        return yield* tooLarge("oni.images.bytes returns at most 4 MiB.", { bytes: ref.bytes });
      }
      const bytes = yield* readRef(ctx, ref);
      if (bytes.byteLength > IMAGE_BYTES_MAX) {
        return yield* tooLarge("oni.images.bytes returns at most 4 MiB.", {
          bytes: bytes.byteLength,
        });
      }
      return bytes;
    }),
    attach: Effect.fn("CodeModeMedia.attach")(function* (ctx, ref) {
      const file = fileOf(dirOf(ctx.threadId), ref);
      if (file === undefined) {
        return yield* oniError("invalid_arguments", "That is not an image reference.", {
          reason: "decode_failed",
        });
      }
      const entry = execMedia(ctx.execId);
      const cacheKey = `${ref.id}:${ref.sha256}`;
      const cached = entry.validatedRefs.get(cacheKey);
      const readAndValidate = Effect.gen(function* () {
        const bytes = yield* readRef(ctx, ref);
        if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
          return yield* tooLarge("The image is larger than a message may carry.", {
            bytes: bytes.byteLength,
          });
        }
        const validated = yield* validateCodeModeImage(
          bytes,
          isMediaMimeType(ref.mimeType) ? ref.mimeType : undefined,
        );
        return {
          kind: "bytes" as const,
          bytes,
          mimeType: validated.mimeType,
          sizeBytes: bytes.byteLength,
        };
      });
      let resolved:
        | {
            readonly kind: "link";
            readonly srcPath: string;
            readonly expected: NonNullable<typeof cached>;
            readonly mimeType: NonNullable<typeof cached>["mimeType"];
            readonly sizeBytes: number;
          }
        | Effect.Success<typeof readAndValidate>
        | undefined;
      if (
        cached !== undefined &&
        cached.path === file &&
        cached.bytes === ref.bytes &&
        cached.bytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      ) {
        const info = yield* Effect.tryPromise({
          try: () => NodeFS.promises.lstat(cached.path),
          catch: () => undefined,
        }).pipe(Effect.option);
        if (Option.isSome(info) && matchesValidatedStat(info.value, cached)) {
          resolved = {
            kind: "link" as const,
            srcPath: cached.path,
            expected: cached,
            mimeType: cached.mimeType,
            sizeBytes: cached.bytes,
          };
        } else {
          entry.validatedRefs.delete(cacheKey);
        }
      }
      resolved ??= yield* readAndValidate;
      if (
        entry.attached.length + entry.attaching >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
        entry.attachedBytes + resolved.sizeBytes > ATTACHED_TOTAL_MAX_BYTES
      ) {
        return yield* tooLarge("The result already carries as many images as a message may.");
      }
      const ext = MIME_EXT[resolved.mimeType] ?? "png";
      const attachmentId = createAttachmentId(ctx.threadId, ext);
      if (attachmentId === null) return yield* ioFailed("no attachment id for this thread");
      const destPath = attachmentFile(attachmentId, resolved.mimeType);
      const baseImage: RunCodeImage = {
        type: "image",
        mimeType: resolved.mimeType,
        attachmentId,
        name: `${ref.id}.${ext}`,
        sizeBytes: resolved.sizeBytes,
      };
      entry.attaching += 1;
      entry.attachedBytes += resolved.sizeBytes;
      const writeEffect: Effect.Effect<RunCodeImage, OniError> =
        resolved.kind === "link"
          ? linkOrCopyFile(resolved.srcPath, destPath, resolved.expected).pipe(
              Effect.flatMap((linked) => {
                if (linked) return Effect.succeed(baseImage);
                entry.validatedRefs.delete(cacheKey);
                return readAndValidate.pipe(
                  Effect.flatMap((fallback) => {
                    const delta = fallback.sizeBytes - resolved.sizeBytes;
                    if (entry.attachedBytes + delta > ATTACHED_TOTAL_MAX_BYTES) {
                      return tooLarge(
                        "The result already carries as many images as a message may.",
                      );
                    }
                    const fallbackExt = MIME_EXT[fallback.mimeType] ?? "png";
                    const fallbackAttachmentId =
                      fallback.mimeType === resolved.mimeType
                        ? attachmentId
                        : createAttachmentId(ctx.threadId, fallbackExt);
                    if (fallbackAttachmentId === null) {
                      return ioFailed("no attachment id for this thread");
                    }
                    const fallbackDestPath = attachmentFile(
                      fallbackAttachmentId,
                      fallback.mimeType,
                    );
                    entry.attachedBytes += delta;
                    return fs.writeFile(fallbackDestPath, fallback.bytes).pipe(
                      Effect.mapError(ioFailed),
                      Effect.tapCause(() =>
                        Effect.sync(() => {
                          entry.attachedBytes -= delta;
                        }),
                      ),
                      Effect.as({
                        type: "image",
                        mimeType: fallback.mimeType,
                        attachmentId: fallbackAttachmentId,
                        name: `${ref.id}.${fallbackExt}`,
                        sizeBytes: fallback.sizeBytes,
                      } satisfies RunCodeImage),
                    );
                  }),
                );
              }),
            )
          : fs
              .writeFile(destPath, resolved.bytes)
              .pipe(Effect.mapError(ioFailed), Effect.as(baseImage));
      const written = yield* fs.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
        Effect.mapError(ioFailed),
        Effect.andThen(writeEffect),
        Effect.onExit(() =>
          Effect.sync(() => {
            entry.attaching -= 1;
          }),
        ),
        Effect.tapCause(() =>
          Effect.sync(() => {
            entry.attachedBytes -= resolved.sizeBytes;
          }),
        ),
      );
      entry.attached.push(written);
      return written;
    }),
    finish: Effect.fn("CodeModeMedia.finish")((execId: ExecId) =>
      Effect.sync(() => {
        const entry = execs.get(execId);
        execs.delete(execId);
        return entry?.attached ?? [];
      }),
    ),
    attachedBytes: Effect.fn("CodeModeMedia.attachedBytes")(function* (image: RunCodeImage) {
      return yield* fs
        .readFile(attachmentFile(image.attachmentId, image.mimeType))
        .pipe(Effect.mapError(ioFailed));
    }),
    attachedPath: (image: RunCodeImage) => attachmentFile(image.attachmentId, image.mimeType),
    cleanupThread: Effect.fn("CodeModeMedia.cleanupThread")(function* (threadId: ThreadId) {
      const dir = dirOf(threadId);
      sweepState.delete(dir);
      yield* fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore);
      yield* fs.remove(legacyDirOf(threadId), { recursive: true, force: true }).pipe(Effect.ignore);
    }),
  });
});

export const layer = Layer.effect(CodeModeMedia, make);
