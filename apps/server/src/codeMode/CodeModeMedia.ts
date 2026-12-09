// @effect-diagnostics nodeBuiltinImport:off - hashes image bytes synchronously while ingesting.
import * as NodeCrypto from "node:crypto";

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

interface ExecMedia {
  readonly pinned: Set<string>;
  readonly validatedRefs: Map<string, MediaMimeType>;
  readonly attached: Array<RunCodeImage>;
  /** Counts attaches still writing, so concurrent ones see each other against the caps. */
  attaching: number;
  attachedBytes: number;
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const execs = new Map<ExecId, ExecMedia>();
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
    const ref = makeRef(id, bytes, validated);
    const entry = execMedia(ctx.execId);
    entry.pinned.add(file);
    entry.validatedRefs.set(`${ref.id}:${ref.sha256}`, validated.mimeType);
    yield* sweep(dirOf(ctx.threadId), yield* Clock.currentTimeMillis);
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
      const bytes = yield* readRef(ctx, ref);
      const entry = execMedia(ctx.execId);
      if (bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
        return yield* tooLarge("The image is larger than a message may carry.", {
          bytes: bytes.byteLength,
        });
      }
      const cachedMime = entry.validatedRefs.get(`${ref.id}:${ref.sha256}`);
      const mimeType =
        cachedMime !== undefined &&
        bytes.byteLength === ref.bytes &&
        NodeCrypto.createHash("sha256").update(bytes).digest("hex") === ref.sha256
          ? cachedMime
          : (yield* validateCodeModeImage(
              bytes,
              isMediaMimeType(ref.mimeType) ? ref.mimeType : undefined,
            )).mimeType;
      if (
        entry.attached.length + entry.attaching >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS ||
        entry.attachedBytes + bytes.byteLength > ATTACHED_TOTAL_MAX_BYTES
      ) {
        return yield* tooLarge("The result already carries as many images as a message may.");
      }
      const ext = MIME_EXT[mimeType] ?? "png";
      const attachmentId = createAttachmentId(ctx.threadId, ext);
      if (attachmentId === null) return yield* ioFailed("no attachment id for this thread");
      entry.attaching += 1;
      entry.attachedBytes += bytes.byteLength;
      const written = yield* fs.makeDirectory(config.attachmentsDir, { recursive: true }).pipe(
        Effect.andThen(fs.writeFile(attachmentFile(attachmentId, mimeType), bytes)),
        Effect.mapError(ioFailed),
        Effect.onExit(() =>
          Effect.sync(() => {
            entry.attaching -= 1;
          }),
        ),
        Effect.tapCause(() =>
          Effect.sync(() => {
            entry.attachedBytes -= bytes.byteLength;
          }),
        ),
        Effect.as({
          type: "image",
          mimeType,
          attachmentId,
          name: `${ref.id}.${ext}`,
          sizeBytes: bytes.byteLength,
        } satisfies RunCodeImage),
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
      yield* fs.remove(dirOf(threadId), { recursive: true, force: true }).pipe(Effect.ignore);
      yield* fs.remove(legacyDirOf(threadId), { recursive: true, force: true }).pipe(Effect.ignore);
    }),
  });
});

export const layer = Layer.effect(CodeModeMedia, make);
