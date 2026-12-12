import {
  type MemoryError,
  type MemoryScopeId,
  type OrchestrationV2ConversationMessage,
  OrchestratorMcpFailure,
} from "@onicode/contracts";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as MemoryService from "../../../memory/MemoryService.ts";
import { GLOBAL_SCOPE } from "../../../memory/MemoryStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { MemoryToolkit } from "./tools.ts";

const DEFAULT_LIMIT = 10;

const isDirectUserMessage = (message: OrchestrationV2ConversationMessage): boolean =>
  message.role === "user" &&
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined &&
  message.notification === undefined &&
  message.delegatedCompletion === undefined &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined &&
  message.idleCompaction === undefined &&
  message.workflowScript !== true;

const failure = (error: MemoryError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "not_found"
        ? "not_found"
        : error.code === "conflict"
          ? "conflict"
          : error.code === "refused"
            ? "capability_denied"
            : error.code === "unavailable"
              ? "orchestration_error"
              : "invalid_request",
    message: error.message,
  });

// Untraced: called only inside `MemoryMcp.withAgent`, which already owns the span.
const memoryAgent = Effect.fnUntraced(function* (forWrite: boolean) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const execId = scope.codeExec?.execId;
  if (scope.thread === undefined) {
    return {
      linked: scope.client?.linked === true,
      workflowRun: false,
      ...(execId === undefined ? {} : { execId }),
    } satisfies MemoryService.MemoryAgent;
  }
  const threadId = scope.thread.threadId;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
  if (shell === null || shell.deletedAt !== null) {
    return yield* new OrchestratorMcpFailure({
      code: "thread_not_found",
      message: "The calling thread was not found.",
    });
  }
  const runId = shell.activeRunId ?? shell.latestRunId;
  let scheduledTaskId: MemoryService.MemoryAgent["scheduledTaskId"];
  let humanSteered = false;
  if (forWrite && runId !== null) {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const prompt = yield* projections
      .getRunMessage(threadId, runId)
      .pipe(Effect.mapError(unavailable));
    scheduledTaskId = prompt?.scheduledTaskId;
    if (scheduledTaskId !== undefined || prompt?.creationSource === "server") {
      humanSteered = (yield* projections
        .getThreadRecords(threadId, ["messages"], {
          messageRunIds: [runId],
          messageRoles: ["user"],
        })
        .pipe(Effect.mapError(unavailable))).messages.some(isDirectUserMessage);
    }
  }
  return {
    threadId,
    projectId: shell.projectId,
    providerInstanceId: scope.thread.providerInstanceId,
    interactionMode: shell.interactionMode,
    linked:
      scope.client?.linked === true ||
      (shell.linkOrigin !== undefined && shell.linkOrigin.adopted !== true),
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
    ...(humanSteered ? { humanSteered: true } : {}),
    workflowRun: shell.workflowRun !== undefined,
    turnKey: `${threadId}:${runId ?? "idle"}`,
    ...(execId === undefined ? {} : { execId }),
  } satisfies MemoryService.MemoryAgent;
});

const withAgent = Effect.fn("MemoryMcp.withAgent")(function* <A>(
  forWrite: boolean,
  use: (
    memory: MemoryService.MemoryService["Service"],
    agent: MemoryService.MemoryAgent,
  ) => Effect.Effect<A, MemoryError>,
) {
  const memory = yield* MemoryService.MemoryService;
  const agent = yield* memoryAgent(forWrite);
  return yield* use(memory, agent).pipe(Effect.mapError(failure));
});

const scopeChoice = (scope: MemoryScopeId) =>
  scope === GLOBAL_SCOPE ? ("global" as const) : ("project" as const);

const writeResult = (ref: MemoryService.MemoryWriteRef) => ({
  scope: scopeChoice(ref.scope),
  name: ref.name,
  created: ref.created,
  ...(ref.revisionId === undefined ? {} : { revisionId: ref.revisionId }),
  ...(ref.updatedAt === undefined ? {} : { updatedAt: ref.updatedAt }),
});

const noteFields = (note: MemoryService.AgentNoteHit) => ({
  scope: scopeChoice(note.scope),
  name: note.name,
  type: note.type,
  title: note.title,
  description: note.description,
  writer: note.writer,
  ...(note.originThreadId === undefined ? {} : { originThreadId: note.originThreadId }),
  ...(note.updatedAt === undefined ? {} : { updatedAt: note.updatedAt }),
});

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  oni_memory_save: McpToolAccess.actsAsCaller((input) =>
    withAgent(true, (memory, agent) => memory.agentSave(agent, input)).pipe(
      Effect.map(writeResult),
    ),
  ),
  oni_memory_update: McpToolAccess.actsAsCaller((input) =>
    withAgent(true, (memory, agent) => memory.agentUpdate(agent, input)).pipe(
      Effect.map(writeResult),
    ),
  ),
  oni_memory_delete: McpToolAccess.actsAsCaller((input) =>
    withAgent(true, (memory, agent) => memory.agentDelete(agent, input)).pipe(
      Effect.map(writeResult),
    ),
  ),
  oni_memory_read: McpToolAccess.reads((input) =>
    withAgent(false, (memory, agent) => memory.agentRead(agent, input)).pipe(
      Effect.map(({ notes, missing, foundInOtherScope }) => ({
        notes: notes.map((note) => ({ ...noteFields(note), body: note.body })),
        missing,
        ...(foundInOtherScope === undefined
          ? {}
          : {
              foundInOtherScope: foundInOtherScope.map((entry) => ({
                name: entry.name,
                scope: scopeChoice(entry.scope),
              })),
            }),
      })),
    ),
  ),
  oni_memory_search: McpToolAccess.readsHistory((input) =>
    Effect.gen(function* () {
      const limit = input.limit ?? DEFAULT_LIMIT;
      const memory = yield* MemoryService.MemoryService;
      const agent = yield* memoryAgent(false);
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const search = yield* ThreadSearch.ThreadSearch;
      const notesEffect = memory
        .agentSearch(agent, { query: input.query, limit, includeProjectIds: false })
        .pipe(Effect.mapError(failure));
      const threadsEffect =
        input.threads === false
          ? Effect.succeed([] as ReadonlyArray<ThreadSearch.ThreadRecallHit>)
          : memory.agentRecallProjectIds(agent).pipe(
              Effect.mapError(failure),
              Effect.flatMap((projectIds) =>
                search
                  .recall({
                    query: input.query,
                    projectIds,
                    limit,
                    callerThreadId: scope.thread?.threadId,
                  })
                  .pipe(Effect.mapError(unavailable)),
              ),
            );
      const [found, threads] = yield* Effect.all([notesEffect, threadsEffect], {
        concurrency: "unbounded",
      });
      return {
        notes: found.notes.map(noteFields),
        threads: threads.map((hit) => ({
          ...hit,
          link: McpInvocationContext.threadLinkFor(scope, hit.threadId, hit.title),
        })),
      };
    }),
  ),
});
