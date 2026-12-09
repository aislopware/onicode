import * as NodeURL from "node:url";

import {
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@onicode/contracts";
import { validateImageBytes } from "@onicode/shared/imageValidation";
import { viewedImagePreviewPath } from "@onicode/shared/mediaPreview";
import { graphemeFloor } from "@onicode/shared/String";
import { toolOutputImages } from "@onicode/shared/toolOutput";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath, resolveAttachmentPathById } from "../attachmentStore.ts";
import {
  canonicalCorruptedMediaCode,
  isCorruptedMediaFailure,
} from "../provider/corruptedMedia.ts";
import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

const MAX_CANDIDATE_FILES = 20;
const MAX_PRIOR_RUNS_TO_SCAN = 5;
const MAX_FAILURE_MESSAGE_CHARS = 4_096;
const CANDIDATE_READ_TIMEOUT = "500 millis";
const MAX_ATTRIBUTION_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_ATTRIBUTION_DECODED_PIXELS = 16_000_000;
const MAX_ATTRIBUTION_VALIDATION_MS = 200;

const VALIDATABLE_VIEWED_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

const VALIDATABLE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/bmp",
  "image/x-ms-bmp",
  "image/x-bmp",
]);

interface ImageCandidate {
  readonly itemId: TurnItemId;
  readonly runId: RunId | null;
  readonly name: string;
  readonly attachmentId?: string;
  readonly filePath: string | null;
  readonly inlineBase64?: string;
  readonly declaredMimeType?: string;
  readonly fromViewedPath?: boolean;
}

const providerLabel = (driver: string): string => {
  switch (driver) {
    case "antigravity":
      return "Antigravity";
    case "claudeAgent":
      return "Claude";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "cursor":
      return "Cursor";
    case "pi":
      return "Pi";
    case "muse":
      return "Muse";
    case "kiro":
      return "Kiro";
    case "grok":
      return "Grok";
    case "fx":
      return "fx";
    default:
      return "The provider";
  }
};

const formatCandidateLabel = (candidate: ImageCandidate): string => {
  const parts = [`item ${candidate.itemId}`];
  if (candidate.name.length > 0 && candidate.name !== candidate.attachmentId) {
    parts.push(candidate.name);
  }
  if (candidate.attachmentId !== undefined) parts.push(`attachment ${candidate.attachmentId}`);
  return parts.join(", ");
};

const fileBasename = (filePath: string): string => {
  const parts = filePath.split(/[\\/]/);
  return parts.at(-1) || filePath;
};

const clampMessage = (message: string): string =>
  message.length <= MAX_FAILURE_MESSAGE_CHARS
    ? message
    : `${message.slice(0, graphemeFloor(message, MAX_FAILURE_MESSAGE_CHARS - 1))}…`;

const resolveViewedFilePath = (
  path: Path.Path,
  rawPath: string,
  workspaceRoot: string | null,
): string | null => {
  let normalized = rawPath;
  if (normalized.startsWith("file://")) {
    try {
      normalized = NodeURL.fileURLToPath(normalized);
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(normalized)) return normalized;
  if (workspaceRoot === null) return null;
  return path.resolve(workspaceRoot, normalized);
};

function collectImageCandidates(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  attachmentsDir: string,
  workspaceRoot: string | null,
  path: Path.Path,
): ReadonlyArray<ImageCandidate> {
  const candidates: Array<ImageCandidate> = [];
  for (let i = items.length - 1; i >= 0 && candidates.length < MAX_CANDIDATE_FILES; i -= 1) {
    const item = items[i]!;
    if (item.type === "dynamic_tool") {
      const images = toolOutputImages(item.output);
      for (let j = images.length - 1; j >= 0 && candidates.length < MAX_CANDIDATE_FILES; j -= 1) {
        const image = images[j]!;
        const filePath =
          image.attachmentId !== undefined
            ? resolveAttachmentPathById({ attachmentsDir, attachmentId: image.attachmentId })
            : null;
        candidates.push({
          itemId: item.id,
          runId: item.runId,
          name: item.toolName ?? "",
          ...(image.attachmentId === undefined ? {} : { attachmentId: image.attachmentId }),
          filePath,
          ...(image.data === undefined ? {} : { inlineBase64: image.data }),
          declaredMimeType: image.mimeType,
        });
      }
      const viewed = viewedImagePreviewPath(item.viewedImagePath);
      if (viewed !== undefined && candidates.length < MAX_CANDIDATE_FILES) {
        const ext = path.extname(viewed).toLowerCase();
        const declaredMimeType = VALIDATABLE_VIEWED_MIME_BY_EXT[ext];
        const filePath =
          declaredMimeType === undefined
            ? null
            : resolveViewedFilePath(path, viewed, workspaceRoot);
        candidates.push({
          itemId: item.id,
          runId: item.runId,
          name: fileBasename(viewed),
          filePath,
          ...(declaredMimeType === undefined ? {} : { declaredMimeType }),
          fromViewedPath: true,
        });
      }
    } else if (item.type === "user_message" && item.attachments.length > 0) {
      for (
        let j = item.attachments.length - 1;
        j >= 0 && candidates.length < MAX_CANDIDATE_FILES;
        j -= 1
      ) {
        const attachment = item.attachments[j]!;
        if (attachment.type !== "image") continue;
        const filePath = resolveAttachmentPath({ attachmentsDir, attachment });
        candidates.push({
          itemId: item.id,
          runId: item.runId,
          name: attachment.name,
          attachmentId: attachment.id,
          filePath,
          declaredMimeType: attachment.mimeType,
        });
      }
    }
  }
  return candidates;
}

const readRegularCandidateBytes = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.lstat(filePath).pipe(
    Effect.flatMap((info) =>
      info.type === "File"
        ? fileSystem.stream(filePath, { bytesToRead: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 }).pipe(
            Stream.runCollect,
            Effect.map((chunks) => Buffer.concat(chunks)),
          )
        : Effect.succeed(null),
    ),
    Effect.timeoutOption(CANDIDATE_READ_TIMEOUT),
    Effect.map(Option.getOrNull),
    Effect.orElseSucceed(() => null),
  );

/**
 * Enriches a corrupted-media terminal failure with the specific item and attachment/file that
 * failed image decoding on disk, or the most recent image item in the failing turn.
 */
export const enrichCorruptedMediaFailure = Effect.fn("orchestrationV2.enrichCorruptedMediaFailure")(
  function* (input: {
    readonly driver: string;
    readonly threadId: ThreadId;
    readonly runId: RunId | undefined;
    readonly providerThreadId: ProviderThreadId;
    readonly failure: OrchestrationV2ProviderFailure;
    readonly projections: Pick<
      ProjectionStoreV2["Service"],
      "getThread" | "getThreadRecords" | "getTimelinePage"
    >;
    readonly attachmentsDir: string;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    if (!isCorruptedMediaFailure(input.failure)) return input.failure;
    const { attachmentsDir, fileSystem, path } = input;
    const canonicalCode = canonicalCorruptedMediaCode(input.failure.code);

    const thread = yield* input.projections
      .getThread(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const { runs, attempts } = yield* input.projections
      .getThreadRecords(input.threadId, ["runs", "attempts"])
      .pipe(Effect.orElseSucceed(() => ({ runs: [], attempts: [] })));
    const workspaceRoot = thread?.worktreePath ?? null;
    const failingRun =
      input.runId === undefined ? undefined : runs.find((run) => run.id === input.runId);
    const nativeThreadByAttempt = new Map(
      attempts.map((attempt) => [attempt.id, attempt.nativeThreadId] as const),
    );
    const failingNativeThreadId =
      failingRun?.activeAttemptId != null
        ? nativeThreadByAttempt.get(failingRun.activeAttemptId)
        : undefined;

    const targetRunIds: Array<RunId> = [];
    if (input.runId !== undefined) targetRunIds.push(input.runId);
    const priorRuns = runs
      .filter((run) => {
        if (
          run.providerThreadId !== input.providerThreadId ||
          run.id === input.runId ||
          run.status === "rolled_back" ||
          (failingRun !== undefined && run.ordinal >= failingRun.ordinal)
        ) {
          return false;
        }
        if (failingNativeThreadId !== undefined && run.activeAttemptId !== null) {
          const priorNativeThreadId = nativeThreadByAttempt.get(run.activeAttemptId);
          if (priorNativeThreadId !== undefined && priorNativeThreadId !== failingNativeThreadId) {
            return false;
          }
        }
        return true;
      })
      .toSorted((left, right) => right.ordinal - left.ordinal)
      .slice(0, MAX_PRIOR_RUNS_TO_SCAN);
    for (const prior of priorRuns) targetRunIds.push(prior.id);
    if (targetRunIds.length === 0) return input.failure;

    const targetRunIdSet = new Set(targetRunIds);
    const page = yield* input.projections
      .getTimelinePage(input.threadId, {
        view: "activity",
        beforePosition: Number.POSITIVE_INFINITY,
        limit: 200,
      })
      .pipe(Effect.orElseSucceed(() => ({ items: [] })));
    const orderedItems = page.items
      .map((entry) => entry.item)
      .filter(
        (item) =>
          item.runId !== null &&
          targetRunIdSet.has(item.runId) &&
          (item.type === "dynamic_tool" || item.type === "user_message"),
      );

    const candidates = collectImageCandidates(orderedItems, attachmentsDir, workspaceRoot, path);
    if (candidates.length === 0) return input.failure;

    const harness = providerLabel(input.driver);
    const recoveryTail =
      "Send another message to continue in a fresh session with this thread's context.";
    const rawDetail = input.failure.message.replace(/\s+/g, " ").trim();
    const rawSnippet =
      rawDetail.length > 0
        ? `; provider error: ${rawDetail.length > 140 ? `${rawDetail.slice(0, 139)}…` : rawDetail}`
        : "";

    let totalInputBytes = 0;
    let totalDecodedPixels = 0;
    const scanStartedAt = performance.now();

    for (const candidate of candidates) {
      if (
        totalInputBytes >= MAX_ATTRIBUTION_INPUT_BYTES ||
        totalDecodedPixels >= MAX_ATTRIBUTION_DECODED_PIXELS ||
        performance.now() - scanStartedAt >= MAX_ATTRIBUTION_VALIDATION_MS
      ) {
        break;
      }
      let bytes: Buffer | null = null;
      if (candidate.filePath !== null) {
        bytes = yield* readRegularCandidateBytes(fileSystem, candidate.filePath);
      } else if (
        candidate.inlineBase64 !== undefined &&
        Math.ceil((candidate.inlineBase64.length * 3) / 4) <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      ) {
        bytes = Buffer.from(candidate.inlineBase64, "base64");
      }
      if (bytes === null || bytes.byteLength > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) continue;
      if (totalInputBytes > 0 && totalInputBytes + bytes.byteLength > MAX_ATTRIBUTION_INPUT_BYTES) {
        continue;
      }
      totalInputBytes += bytes.byteLength;
      yield* Effect.yieldNow;
      const validated = validateImageBytes(bytes, {
        declaredMimeType: candidate.declaredMimeType,
      });
      if (validated.ok) {
        totalDecodedPixels += validated.width * validated.height;
        continue;
      }
      const normalizedDeclared = candidate.declaredMimeType?.split(";", 1)[0]?.trim().toLowerCase();
      // Avoid blaming formats validateImageBytes does not inspect (e.g. SVG, HEIC, or untyped viewed files).
      if (
        validated.mimeType === null &&
        bytes.byteLength > 0 &&
        (normalizedDeclared === undefined || !VALIDATABLE_IMAGE_MIME_TYPES.has(normalizedDeclared))
      ) {
        continue;
      }
      return {
        ...input.failure,
        code: canonicalCode,
        retryable: input.failure.retryable ?? true,
        message: clampMessage(
          `${harness} rejected corrupted media (likely cause: ${formatCandidateLabel(candidate)}, ${bytes.byteLength} bytes: ${validated.detail}${rawSnippet}). ${recoveryTail}`,
        ),
      };
    }

    const recentInFailingRun =
      input.runId === undefined
        ? candidates[0]
        : candidates.find((candidate) => candidate.runId === input.runId);
    if (recentInFailingRun === undefined) return input.failure;
    return {
      ...input.failure,
      code: canonicalCode,
      retryable: input.failure.retryable ?? true,
      message: clampMessage(
        `${harness} rejected media in this session (most recent image: ${formatCandidateLabel(recentInFailingRun)}${rawSnippet}). ${recoveryTail}`,
      ),
    };
  },
);
