import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import { isAttachmentOnlyBootstrapPrompt } from "@onicode/shared/composerContextReferences";
import {
  CommandId,
  type ChatAttachment,
  type MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type RunId,
  type ServerSettingsError,
  TextGenerationError,
  type ThreadId,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  conversationRuns,
  forkContextSuperseded,
  readFreshRunUserMessages,
} from "./contextBoundary.ts";
import { neverStarted } from "./RestartBackgroundNote.ts";
import type { OrchestratorV2Error } from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

import { boundedRedactedText } from "@onicode/provider-core/server/failure";
import { formatThreadTitleContext } from "@onicode/provider-core/server/threadTitleContext";
import { timeoutResponse } from "@onicode/provider-core/server/textGenerationOperations";
import { NEW_THREAD_TITLE } from "@onicode/shared/threadTitles";

// A queued message that had not started by the fork never joined its conversation, whether it
// was cancelled, rewound or is still held.
const unjoinedRunIds = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  forkCreatedAt: DateTime.Utc,
): ReadonlySet<RunId> =>
  new Set(
    runs.flatMap((run) =>
      neverStarted(run) ||
      (run.restartContinuationOfRunId === undefined &&
        run.startedAt !== null &&
        DateTime.isGreaterThan(run.startedAt, forkCreatedAt))
        ? [run.id]
        : [],
    ),
  );

export class ThreadTitleRegenerationService extends Context.Service<
  ThreadTitleRegenerationService,
  {
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly requestId: CommandId;
      readonly kind:
        | { readonly type: "initial"; readonly messageId: MessageId }
        // `refresh` is a regeneration the server started, so it reports no outcome to a client.
        | { readonly type: "regenerate" | "refresh" };
    }) => Effect.Effect<
      void,
      | OrchestratorV2Error
      | ProjectStore.ProjectStoreV2Error
      | ServerSettingsError
      | ThreadManagementService.ThreadManagementProviderInstanceDisabledError
    >;
  }
>()("onicode/orchestration-v2/ThreadTitleRegenerationService") {}

type Outcome =
  | { readonly status: "renamed"; readonly title: string; readonly needsRefinement: boolean }
  | {
      readonly status: "unchanged";
      /** The title the generator read and kept, restored over a label that landed meanwhile. */
      readonly title: string;
      readonly needsRefinement: boolean;
    }
  | { readonly status: "failed"; readonly message: string };

const MAX_FAILURE_MESSAGE_LENGTH = 300;
// Bounds all initial-title attempts; runners otherwise wait minutes each, keeping the shimmer on.
const INITIAL_TITLE_TIMEOUT = "45 seconds";
const isTextGenerationError = Schema.is(TextGenerationError);
const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);
// An auth, permission or quota refusal fails the same way on every attempt.
const PROVIDER_REFUSAL = /\b(?:40[13]|forbidden|unauthori[sz]ed|quota|usage limit)\b/iu;

const isRetryableFailure = (error: unknown) =>
  !(isTextGenerationError(error) && PROVIDER_REFUSAL.test(error.detail));

function failureMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  const lines = isTextGenerationError(error)
    ? error.detail
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    : [];
  const detail = lines.at(-1);
  if (detail === undefined) return "Title generation failed.";
  return boundedRedactedText(detail, MAX_FAILURE_MESSAGE_LENGTH);
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;

  const complete = (input: {
    readonly threadId: ThreadId;
    readonly requestId: CommandId;
    readonly kind: { readonly type: "initial" | "regenerate" | "refresh" };
    readonly outcome: Outcome;
  }) =>
    threads
      .dispatch({
        type: "thread.title.regeneration.complete",
        commandId: CommandId.make(`${input.requestId}:title-complete`),
        threadId: input.threadId,
        requestId: input.requestId,
        ...(input.outcome.status === "failed" ? {} : { title: input.outcome.title }),
        ...(input.outcome.status === "failed"
          ? {}
          : {
              generated: {
                needsRefinement: input.outcome.needsRefinement,
                readWholeThread: input.kind.type !== "initial",
              },
            }),
        ...(input.kind.type === "regenerate"
          ? {
              outcome: {
                status: input.outcome.status,
                ...(input.outcome.status === "failed" ? { message: input.outcome.message } : {}),
              },
            }
          : {}),
      })
      .pipe(Effect.asVoid);

  const readConversation = (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
    providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>,
    forkRun?: OrchestrationV2Run,
  ) =>
    readFreshRunUserMessages(threads, threadId, runs).pipe(
      Effect.map((turnItems) => conversationRuns({ runs, turnItems, providerThreads }, forkRun)),
    );

  const messagesThroughRun = Effect.fn("ThreadTitleRegenerationService.messagesThroughRun")(
    function* (
      forkThreadId: ThreadId,
      threadId: ThreadId,
      runId: RunId,
      forkCreatedAt: DateTime.Utc,
    ) {
      const source = yield* threads.getThreadRecords(
        threadId,
        ["messages", "runs", "contextTransfers", "providerThreads"],
        { messageRoles: ["user", "assistant"] },
      );
      const inheritedRunIds = new Set(yield* projections.getForkSourceRunIds(forkThreadId));
      const forkRun = source.runs.find((run) => run.id === runId && inheritedRunIds.has(run.id));
      if (forkRun === undefined) return undefined;
      const runs = source.runs
        .filter((run) => run.ordinal <= forkRun.ordinal && inheritedRunIds.has(run.id))
        .map((run) =>
          run.status === "rolled_back"
            ? {
                ...run,
                status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
              }
            : run,
        );
      const conversation = yield* readConversation(
        threadId,
        runs,
        source.providerThreads,
        runs.find((run) => run.id === runId),
      );
      const unjoined = unjoinedRunIds(source.runs, forkCreatedAt);
      const messages = source.messages.filter((message) => {
        if (message.streaming) return false;
        if (message.runId === null) {
          return conversation.boundary === 0 && source.thread.historyOrigin === "v1_import";
        }
        return !unjoined.has(message.runId) && conversation.runIds.has(message.runId);
      });
      return { ...source, messages, boundary: conversation.boundary };
    },
  );

  // A fork starts with no messages of its own, so its subject lives in the history it inherited.
  // Like a portable fork handoff, it stops where a fresh session discarded the older context.
  const forkSource = Effect.fn("ThreadTitleRegenerationService.forkSource")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if (thread.forkedFrom?.type !== "run" || thread.lineage.sideChat === true) return undefined;
    const own = yield* threads.getThreadRecords(thread.id, ["runs", "contextTransfers"]);
    if ((yield* readConversation(thread.id, own.runs, [])).boundary > 0) return undefined;
    let title: string | undefined;
    const history: Array<ReadonlyArray<OrchestrationV2ConversationMessage>> = [];
    const seen = new Set([thread.id]);
    let current = thread;
    let contextTransfers = own.contextTransfers;
    while (
      current.forkedFrom?.type === "run" &&
      current.lineage.sideChat !== true &&
      !seen.has(current.forkedFrom.threadId) &&
      !forkContextSuperseded(current.id, contextTransfers)
    ) {
      const { threadId, runId } = current.forkedFrom;
      seen.add(threadId);
      const source = yield* messagesThroughRun(current.id, threadId, runId, current.createdAt);
      if (source === undefined) break;
      history.push(source.messages);
      title ??= source.thread.title;
      if (source.boundary > 0) break;
      current = source.thread;
      contextTransfers = source.contextTransfers;
    }
    const context = formatThreadTitleContext(history.reverse().flat());
    return title === undefined || context.message.length === 0
      ? undefined
      : { title, history: context.message };
  });

  const execute: ThreadTitleRegenerationService["Service"]["execute"] = Effect.fn(
    "ThreadTitleRegenerationService.execute",
  )(function* (input) {
    const outcome: Outcome | { readonly status: "stale" } = yield* Effect.gen(function* () {
      const projection = yield* threads.getThreadRecords(
        input.threadId,
        ["messages"],
        input.kind.type === "initial"
          ? { messageIds: [input.kind.messageId] }
          : { messageRoles: ["user", "assistant"] },
      );
      if (projection.thread.titleRegeneration?.requestId !== input.requestId) {
        return { status: "stale" as const };
      }

      const project = yield* projects.get(projection.thread.projectId);
      if (Option.isNone(project)) {
        return { status: "failed" as const, message: "This thread's project no longer exists." };
      }

      let context: {
        readonly message: string;
        readonly attachments: ReadonlyArray<ChatAttachment>;
      };
      if (input.kind.type === "initial") {
        const messageId = input.kind.messageId;
        const message = projection.messages.find(
          (candidate) => candidate.id === messageId && !candidate.streaming,
        );
        context =
          message === undefined
            ? { message: "", attachments: [] }
            : {
                message: isAttachmentOnlyBootstrapPrompt(message.text) ? "" : message.text,
                attachments: message.attachments,
              };
      } else {
        context = formatThreadTitleContext(
          projection.messages.filter((message) => !message.streaming),
        );
      }
      // A deleted source should not cost the fork its title.
      const inherited = yield* forkSource(projection.thread).pipe(
        Effect.catchTags({
          OrchestratorProjectionError: (error) =>
            isProjectionStoreThreadNotFoundError(error.cause)
              ? Effect.undefined
              : Effect.fail(error),
        }),
      );
      if (
        context.message.length === 0 &&
        context.attachments.length === 0 &&
        inherited === undefined
      ) {
        return {
          status: "failed" as const,
          message: "This thread has no messages to title yet.",
        };
      }
      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        projection.thread.projectId,
      ).settings;
      // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
      const worktreePath = projection.thread.worktreePath;
      const worktreeExists =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      const result = yield* textGeneration.generateThreadTitle({
        cwd: worktreeExists ? worktreePath : project.value.workspaceRoot,
        message: context.message,
        projectTitle: project.value.title,
        attachments: context.attachments,
        ...(input.kind.type === "initial" ? {} : { previousTitle: projection.thread.title }),
        ...(input.kind.type === "refresh" ? { automatic: true } : {}),
        ...(inherited === undefined ? {} : { forkSource: inherited }),
        instructions: settings.threadTitleInstructions,
        modelSelection: settings.textGenerationModelSelection,
        projectId: projection.thread.projectId,
      });
      const generatedTitle = result.title.trim();
      // The placeholder is the generator saying it has nothing to name the thread by.
      const needsRefinement =
        result.needsRefinement === true || generatedTitle === NEW_THREAD_TITLE;
      return generatedTitle === NEW_THREAD_TITLE ||
        (input.kind.type !== "initial" && generatedTitle === projection.thread.title.trim())
        ? { status: "unchanged" as const, title: projection.thread.title, needsRefinement }
        : { status: "renamed" as const, title: result.title, needsRefinement };
    }).pipe(
      Effect.retry({
        times: input.kind.type === "initial" ? 2 : 0,
        schedule: Schedule.exponential("2 seconds"),
        while: isRetryableFailure,
      }),
      timeoutResponse({
        operation: "generateThreadTitle",
        responseTimeout: input.kind.type === "initial" ? INITIAL_TITLE_TIMEOUT : undefined,
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Thread title generation failed", {
              threadId: input.threadId,
              requestId: input.requestId,
              cause,
            }).pipe(Effect.as({ status: "failed" as const, message: failureMessage(cause) })),
      ),
    );

    if (outcome.status === "stale") {
      return;
    }
    yield* complete({ ...input, outcome });
  });

  return ThreadTitleRegenerationService.of({ execute });
});

export const layer = Layer.effect(ThreadTitleRegenerationService, make);
