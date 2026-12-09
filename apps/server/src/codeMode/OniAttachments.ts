import {
  oniError,
  type OniError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
} from "@onicode/contracts";
import { hostPreviewMimeTypeFromExtension } from "@onicode/shared/filePreview";
import { IMAGE_SIGNATURE_BYTES, imageMimeTypeFromBytes } from "@onicode/shared/image";
import { validateImageBytes } from "@onicode/shared/imageValidation";
import { graphemeCeil } from "@onicode/shared/String";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import * as Upload from "../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import type { McpAttachmentInput } from "../mcp/toolkits/attachment/input.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import { codeModeScriptPath } from "./codeModeScriptPath.ts";

const MEBIBYTE = 1024 * 1024;

/**
 * Pending uploads from workspace files, for the attachment ops a script calls next
 * (`oni.threads.sendAttachments`, `oni.messages.*`). A pending upload is invisible until a send
 * claims it, as one the direct `oni_attachment_prepare_upload` issued.
 */
export class OniAttachments extends Context.Service<
  OniAttachments,
  {
    readonly stage: (
      ctx: ExecContext,
      input: { readonly path: string },
    ) => Effect.Effect<typeof McpAttachmentInput.Type, OniError>;
  }
>()("onicode/codeMode/OniAttachments") {}

const readFailure = (raw: string) => (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound"
    ? oniError("not_found", `${raw} does not exist.`)
    : oniError("internal", `${raw} could not be read.`, {
        reason: "io_failed",
        data: { message: error.message },
      });

const make = Effect.gen(function* () {
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services =
    yield* Effect.context<Effect.Services<ReturnType<typeof Upload.storeAttachmentUpload>>>();

  const stage = Effect.fn("OniAttachments.stage")(function* (
    ctx: ExecContext,
    input: { readonly path: string },
  ) {
    const target = yield* codeModeScriptPath(ctx, input.path);
    const failed = readFailure(input.path);
    const info = yield* fileSystem.stat(target).pipe(Effect.mapError(failed));
    if (info.type !== "File") {
      return yield* oniError("invalid_arguments", `${input.path} is not a file.`);
    }
    const sizeBytes = Number(info.size);
    if (sizeBytes === 0) {
      return yield* oniError("invalid_arguments", `${input.path} is empty.`);
    }
    if (sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES) {
      return yield* oniError(
        "invalid_arguments",
        `${input.path} is over the ${PROVIDER_SEND_TURN_MAX_FILE_BYTES / MEBIBYTE} MiB attachment limit.`,
      );
    }
    const bytes = yield* fileSystem.readFile(target).pipe(Effect.mapError(failed));
    // The bytes decide, as providers reject an image whose declared type disagrees with them or fails decode.
    const detected = imageMimeTypeFromBytes(bytes.subarray(0, IMAGE_SIGNATURE_BYTES));
    const detectedSupportedImage = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
      (type) => type === detected,
    );
    if (detectedSupportedImage !== undefined && sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      return yield* oniError(
        "invalid_arguments",
        `${input.path} is over the ${PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / MEBIBYTE} MiB image limit.`,
        { reason: "image_too_large" },
      );
    }
    const base = path.basename(target);
    const name = base.slice(graphemeCeil(base, base.length - 255));
    const extMimeType = hostPreviewMimeTypeFromExtension(path.extname(name));
    const extClaimsSupportedImage =
      extMimeType !== null &&
      PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.some((type) => type === extMimeType);
    let imageMimeType: (typeof PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES)[number] | undefined;
    let corruptedImage = false;
    if (detectedSupportedImage !== undefined || extClaimsSupportedImage) {
      const validated = validateImageBytes(bytes);
      if (validated.ok) {
        imageMimeType = PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES.find(
          (type) => type === validated.mimeType,
        );
      } else {
        corruptedImage = true;
        yield* FeatureMetrics.count(FeatureMetrics.mediaImageRejections, {
          stage: "attachment_stage",
          format: FeatureMetrics.imageFormatLabel(
            validated.mimeType ?? detectedSupportedImage ?? extMimeType,
          ),
        });
        yield* Effect.logWarning("Staging corrupted image as a plain file attachment", {
          bytes: sizeBytes,
          detail: validated.detail,
        });
      }
    }
    const upload =
      imageMimeType === undefined
        ? {
            type: "file" as const,
            name,
            mimeType: corruptedImage
              ? "application/octet-stream"
              : (extMimeType ?? "application/octet-stream"),
            sizeBytes,
          }
        : { type: "image" as const, name, mimeType: imageMimeType, sizeBytes };
    const claims = yield* Upload.pendingAttachmentClaims(upload).pipe(Effect.provide(services));
    const stored = yield* Upload.storeAttachmentUpload(claims, bytes).pipe(
      Effect.provide(services),
    );
    if (!stored.ok) {
      return yield* oniError("internal", `${input.path} could not be staged: ${stored.detail}`, {
        reason: "io_failed",
      });
    }
    yield* owners.record(claims.attachmentId, McpInvocationContext.pendingUploadOwner(ctx.scope));
    const staged: typeof McpAttachmentInput.Type = {
      ...upload,
      id: claims.attachmentId,
      name: claims.name,
    };
    return staged;
  });

  return OniAttachments.of({ stage });
});

/** Takes `PendingUploadOwners` from `BUILT_IN_DEPS`'s constant, so stage and discard share owners. */
export const layer = Layer.effect(OniAttachments, make);
