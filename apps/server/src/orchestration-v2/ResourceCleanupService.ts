import { ThreadId } from "@onicode/contracts";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { parseAttachmentFileExtension, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as CodeModeDirs from "../codeMode/CodeModeDirs.ts";
import * as HubExecControl from "../codeMode/HubExecControl.ts";
import { cleanupThreadState } from "../codeMode/CodeModeStateStore.ts";
import * as CuaSessions from "../codeMode/ui/CuaSessions.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";

export class ResourceCleanupError extends Schema.TaggedError<ResourceCleanupError>()(
  "ResourceCleanupError",
  {
    operation: Schema.Literals([
      "terminal",
      "preview",
      "device",
      "attachment",
      "scheduled-tasks",
      "code-mode",
      "code-mode-state",
    ]),
    threadId: Schema.optional(Schema.String),
    attachmentId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {}

export class ResourceCleanupService extends Context.Reference<{
  readonly cleanupScheduledTasks: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupTerminals: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  readonly cleanupPreviews: (threadId: string) => Effect.Effect<void, ResourceCleanupError>;
  /** Releases the thread's device claims, as `device_close` does; the devices stay booted. */
  readonly cleanupDevices: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
  /** Closes the thread's code-mode cua-driver client; the shared daemon keeps running. */
  readonly cleanupComputerSessions: (threadId: ThreadId) => Effect.Effect<void>;
  readonly cleanupAttachments: (
    attachmentIds: ReadonlyArray<string>,
  ) => Effect.Effect<void, ResourceCleanupError>;
  /** Ends the thread's scripts and drops their spills, media, grants and journal. */
  readonly cleanupCodeMode: (
    threadId: ThreadId,
    cause: "archive" | "delete",
  ) => Effect.Effect<void, ResourceCleanupError>;
  /** Deletes the thread's script state rows, then the blobs no other thread references. */
  readonly cleanupCodeModeState: (threadId: ThreadId) => Effect.Effect<void, ResourceCleanupError>;
}>("onicode/orchestration-v2/ResourceCleanupService", {
  defaultValue: () => ({
    cleanupScheduledTasks: () => Effect.void,
    cleanupTerminals: () => Effect.void,
    cleanupPreviews: () => Effect.void,
    cleanupDevices: () => Effect.void,
    cleanupComputerSessions: () => Effect.void,
    cleanupAttachments: () => Effect.void,
    cleanupCodeMode: () => Effect.void,
    cleanupCodeModeState: () => Effect.void,
  }),
}) {}

export const layer = Layer.effect(
  ResourceCleanupService,
  Effect.gen(function* () {
    const terminals = yield* TerminalManager.TerminalManager;
    const previews = yield* PreviewManager.PreviewManager;
    const devices = yield* DeviceService.DeviceService;
    const fileSystem = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
    // Code mode's services sit below the whole server; graphs without them have nothing to clean.
    const execs = yield* Effect.serviceOption(HubExecControl.HubExecControl);
    const codeModeDirs = yield* Effect.serviceOption(CodeModeDirs.CodeModeDirs);
    const codeModeGrants = yield* Effect.serviceOption(CodeModeGrants.CodeModeGrants);
    const cuaSessions = yield* Effect.serviceOption(CuaSessions.CuaSessions);
    const stateContext = yield* Effect.context<
      SqlClient.SqlClient | FileSystem.FileSystem | Path.Path | ServerConfig.ServerConfig
    >();
    return {
      cleanupCodeModeState: Effect.fn("ResourceCleanupService.cleanupCodeModeState")(function (
        threadId: ThreadId,
      ) {
        return cleanupThreadState(threadId).pipe(
          Effect.provide(stateContext),
          Effect.mapError(
            (cause) => new ResourceCleanupError({ operation: "code-mode-state", threadId, cause }),
          ),
        );
      }),
      cleanupScheduledTasks: Effect.fn("ResourceCleanupService.cleanupScheduledTasks")(function (
        threadId: ThreadId,
      ) {
        return scheduledTasks
          .deleteForThread(threadId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ResourceCleanupError({ operation: "scheduled-tasks", threadId, cause }),
            ),
          );
      }),
      cleanupTerminals: Effect.fn("ResourceCleanupService.cleanupTerminals")(function (
        threadId: string,
      ) {
        return terminals
          .close({ threadId, deleteHistory: true })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "terminal", threadId, cause }),
            ),
          );
      }),
      cleanupPreviews: Effect.fn("ResourceCleanupService.cleanupPreviews")(function (
        threadId: string,
      ) {
        return previews
          .close({ threadId: ThreadId.make(threadId) })
          .pipe(
            Effect.mapError(
              (cause) => new ResourceCleanupError({ operation: "preview", threadId, cause }),
            ),
          );
      }),
      cleanupDevices: Effect.fn("ResourceCleanupService.cleanupDevices")(function* (
        threadId: ThreadId,
      ) {
        // One close per session, so a reconnecting host does not keep the other hosts' claims.
        const sessions = yield* devices.sessionsForThread(threadId);
        const [, failures] = yield* Effect.partition(
          sessions,
          (session) =>
            devices.close({ threadId, hostId: session.hostId, deviceId: session.deviceId }),
          { concurrency: 1 },
        );
        const [failure] = failures;
        if (failure !== undefined)
          return yield* new ResourceCleanupError({ operation: "device", threadId, cause: failure });
      }),
      cleanupCodeMode: Effect.fn("ResourceCleanupService.cleanupCodeMode")(function* (
        threadId: ThreadId,
        cause: "archive" | "delete",
      ) {
        if (Option.isSome(execs)) {
          // The thread's archive or delete event has usually stopped them already.
          if (yield* execs.value.hasActiveExec(threadId)) {
            yield* execs.value.stopThread(threadId, cause);
          }
          yield* execs.value.clearJournal(threadId);
        }
        if (Option.isSome(codeModeGrants)) yield* codeModeGrants.value.endTurn(threadId);
        if (Option.isSome(codeModeDirs)) {
          yield* codeModeDirs.value
            .cleanupThread(threadId)
            .pipe(
              Effect.mapError(
                (cause) => new ResourceCleanupError({ operation: "code-mode", threadId, cause }),
              ),
            );
        }
      }),
      cleanupComputerSessions: Effect.fn("ResourceCleanupService.cleanupComputerSessions")(
        function* (threadId: ThreadId) {
          if (Option.isSome(cuaSessions)) yield* cuaSessions.value.close(threadId);
        },
      ),
      cleanupAttachments: Effect.fn("ResourceCleanupService.cleanupAttachments")(function (
        attachmentIds: ReadonlyArray<string>,
      ) {
        return Effect.forEach(
          attachmentIds,
          (attachmentId) => {
            const extension = parseAttachmentFileExtension(attachmentId);
            const path =
              resolveAttachmentPathById({
                attachmentsDir: config.attachmentsDir,
                attachmentId,
              }) ??
              (extension
                ? resolveAttachmentRelativePath({
                    attachmentsDir: config.attachmentsDir,
                    relativePath: `${attachmentId}.${extension}`,
                  })
                : null);
            return path === null
              ? Effect.void
              : fileSystem.remove(path, { force: true }).pipe(
                  Effect.andThen(
                    Effect.forEach(DocumentText.extractedTextPaths(path), (sidecar) =>
                      fileSystem.remove(sidecar, { force: true }),
                    ),
                  ),
                  Effect.mapError(
                    (cause) =>
                      new ResourceCleanupError({ operation: "attachment", attachmentId, cause }),
                  ),
                );
          },
          { discard: true, concurrency: 4 },
        );
      }),
    };
  }),
);
