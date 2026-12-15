import { latestRootProviderFailure, runRanAfter } from "@onicode/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import {
  CommandId,
  isOrchestrationV2WorkActive,
  latestProviderTurnForAttempt,
  MessageId,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import * as NodeSqliteClient from "@onicode/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ProjectionRuntimeRecoveryState,
} from "./ProjectionStore.ts";

import * as ServerSettings from "../serverSettings.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import {
  MAX_NO_PROGRESS_ATTEMPTS,
  RECOVERY_PROGRESS_TURN_ITEM_TYPES,
  type RecoveryKind,
  classifyRecoveryFailure,
  evaluateRecoveryBudget,
  recoveryAttemptBucket,
  recoveryChainRunIds,
  recoveryEpisodeDurationMs,
} from "./RecoveryBudget.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  type BackgroundWorkLossCause,
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  continuationFailedBeforePrompt,
  isAwaitedWork,
  isProviderExitContinuationSource,
  isRestartContinuationSource,
  cancelledBeforeStart,
  isRestartNoteSource,
  neverStarted,
  restartCancelledBackgroundWorkNote,
  restartContinuationNote,
} from "./RestartBackgroundNote.ts";

const CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

const NETWORK_CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was interrupted by a network error, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

const HANG_CONTINUE_PROMPT =
  "Continue where you left off. The agent runtime stopped responding during your last turn, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

const MAX_SERVER_RESTART_CHAIN = 3;
const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000;

function restartContinuationBlockReason(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    "thread" | "runtimeRequests" | "providerTurns" | "turnItems"
  >,
  source: OrchestrationV2Run,
  now: DateTime.Utc,
  settled: boolean,
  rollbackPending = false,
) {
  const { thread } = projection;
  if (rollbackPending) return "rollback-pending";
  if (source.status === "rolled_back") return "rolled-back";
  if (thread.archivedAt !== null) return "archived";
  if (thread.deletedAt !== null) return "deleted";
  if (thread.settledOverride === "settled") return "settled";
  if (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now))
    return "snoozed";
  const turn = latestProviderTurnForAttempt(projection.providerTurns, source.activeAttemptId);
  if (
    !settled &&
    turn !== undefined &&
    (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
  )
    return "provider-turn-ended";
  const waitingRequest = projection.runtimeRequests.some(
    (request) =>
      request.kind !== "dynamic_tool_call" &&
      request.kind !== "auth_refresh" &&
      request.responseCapability.type !== "message" &&
      (request.status === "pending" ||
        ((request.status === "expired" || request.status === "cancelled") &&
          request.responseCapability.type === "not_resumable" &&
          turn !== undefined &&
          turn.id === request.providerTurnId)),
  );
  if (waitingRequest) return "runtime-request";
  const waitingSecret = projection.turnItems.some(
    (item) =>
      item.type === "secret_request" &&
      item.runId === source.id &&
      (item.secretStatus === "pending" ||
        (item.secretStatus === "cancelled" &&
          item.completedAt !== null &&
          source.completedAt !== null &&
          DateTime.Equivalence(item.completedAt, source.completedAt))),
  );
  if (waitingSecret) return "secret-request";
}

export function restartContinuationBlocked(
  ...args: Parameters<typeof restartContinuationBlockReason>
) {
  return restartContinuationBlockReason(...args) !== undefined;
}

/** A Stop from the user, or from the parent that delegated the task, that a restart cut short. */
export const restartStopRequested = Effect.fn("RestartContinuation.restartStopRequested")(
  function* <E>(
    getThreadRecords: <K extends ProjectionRecordField>(
      threadId: ThreadId,
      fields: ReadonlyArray<K>,
      filter: ProjectionRecordFilter,
    ) => Effect.Effect<ProjectionRecords<K>, E>,
    thread: Pick<ProjectionRuntimeRecoveryState["thread"], "id" | "lineage" | "forkedFrom">,
    source: Pick<OrchestrationV2Run, "id" | "delegatedTaskId">,
  ) {
    const { turnItems } = yield* getThreadRecords(thread.id, ["turnItems"], {
      turnItemRunIds: [source.id],
      turnItemTypes: ["run_interrupt_request"],
      turnItemStatuses: ["completed"],
    });
    if (turnItems.some((item) => item.runId === source.id && item.type === "run_interrupt_request"))
      return true;
    const { lineage, forkedFrom } = thread;
    const taskId =
      source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    if (
      lineage.relationshipToParent !== "subagent" ||
      lineage.parentThreadId === null ||
      taskId === undefined
    )
      return false;
    const task = (yield* getThreadRecords(lineage.parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    })).subagents.find((candidate) => candidate.id === taskId);
    // A settled task no longer owns later work in its thread.
    if (
      task === undefined ||
      task.runId === null ||
      task.result !== null ||
      !isOrchestrationV2WorkActive(task.status)
    )
      return false;
    return (
      (yield* getThreadRecords(lineage.parentThreadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: [task.runId],
      })).turnItems.length > 0
    );
  },
);

/** App-owned delegations continue in their own threads and report back. */
function hasOpenAwaitedWork(
  projection: Pick<ProjectionRuntimeRecoveryState, "runs" | "turnItems">,
  providerThread: ProjectionRuntimeRecoveryState["providerThreads"][number],
): boolean {
  const openItem = projection.turnItems.some((item) => {
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting")
      return false;
    if (
      item.type === "subagent" &&
      item.origin === "app_owned" &&
      (item.childThreadId !== null || item.remoteChild !== undefined)
    )
      return false;
    const work = cancelledTurnItemWork(item);
    return (
      work !== undefined &&
      isAwaitedWork(work) &&
      awaitingProviderThreadId(item, projection.runs) === providerThread.id
    );
  });
  return (
    openItem ||
    (providerThread.ownerNodeId === null &&
      (providerThread.pendingBackgroundTasks ?? []).some((task) =>
        isAwaitedWork(cancelledRosterTaskWork(task)),
      ))
  );
}

/** Settled runs require a live session so stale crash records cannot wake them. */
export function restartContinuationRun(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    | "thread"
    | "runs"
    | "providerThreads"
    | "providerSessions"
    | "providerTurns"
    | "runtimeRequests"
    | "turnItems"
  >,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status !== "queued" &&
      !neverStarted(candidate) &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (!run) return;
  const preparedContinuation =
    run.status === "starting" && run.restartContinuationOfRunId !== undefined;
  const settled = run.status === "completed" || run.status === "waiting";
  if (run.status !== "running" && !preparedContinuation && !settled) return;
  if (restartContinuationBlocked(projection, run, now, settled)) return;
  const liveTurnRequired = !preparedContinuation && !settled;
  if (projection.thread.providerInstanceId !== run.providerInstanceId) return;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeThreadRef.strength !== "strong" ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    (liveTurnRequired && providerThread.status !== "active") ||
    providerThread.status === "closed" ||
    providerThread.status === "archived"
  )
    return;
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread.providerSessionId,
  );
  // Adapters remain ready during turns; only stopped or failed sessions rule out liveness.
  if (
    session === undefined ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    (!preparedContinuation && (session.status === "stopped" || session.status === "error"))
  )
    return;
  if (settled) return hasOpenAwaitedWork(projection, providerThread) ? run : undefined;
  if (
    liveTurnRequired &&
    !projection.providerTurns.some(
      (turn) =>
        turn.providerThreadId === providerThread.id &&
        turn.runAttemptId === run.activeAttemptId &&
        turn.status === "running",
    )
  )
    return;
  return run;
}

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly sourceRunId: RunId;
    readonly processLossCount?: number;
    readonly cause?: BackgroundWorkLossCause;
    readonly recovery?: EffectOutbox.OrchestrationEffectRecoveryV2;
    readonly priorInTurnRetriesByRunId?: ReadonlyMap<RunId, number>;
    readonly priorProgressByRunId?: ReadonlyMap<RunId, boolean>;
  }) {
    const ids = { threadId: input.threadId, sourceRunId: input.sourceRunId };
    const skip = (reason: string) =>
      Effect.logInfo("orchestration-v2.restart-continuation.skipped", { ...ids, reason });
    const settings = yield* ServerSettings.ServerSettingsService;
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return yield* skip("settings-unavailable");
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const messageId = MessageId.make(`message:restart-continuation:${input.sourceRunId}`);
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      [
        "messages",
        "runs",
        "providerThreads",
        "providerTurns",
        "attempts",
        "runtimeRequests",
        "turnItems",
      ],
      { messageIds: [messageId], turnItemTypes: ["secret_request", "error"] },
    );
    if (projection.messages.some((message) => message.id === messageId))
      return yield* skip("already-dispatched");
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
    if (!source) return yield* skip("source-not-found");
    const rootFailure = latestRootProviderFailure(source, projection.turnItems);
    const sourceTurn = latestProviderTurnForAttempt(
      projection.providerTurns,
      source.activeAttemptId,
    );
    const providerCrash =
      input.cause === "provider_exit" &&
      isProviderExitContinuationSource(source, projection.providerTurns, rootFailure);
    const startRetryOfRecovery =
      input.cause === "provider_exit" &&
      continuationFailedBeforePrompt(source, projection.providerTurns);
    const isProviderRecovery = providerCrash || startRetryOfRecovery;
    const sourceProviderThread = projection.providerThreads?.find(
      (candidate) => candidate.id === source.providerThreadId,
    );
    const crashMetricProvider = FeatureMetrics.providerKind(
      sourceProviderThread?.driver ?? source.providerInstanceId,
    );
    const now = yield* DateTime.now;
    const outboxOption = yield* Effect.serviceOption(EffectOutbox.EffectOutboxV2);
    const sqlOption = Option.isSome(outboxOption)
      ? Option.none<SqlClient.SqlClient>()
      : yield* Effect.serviceOption(SqlClient.SqlClient);
    const rollbackPending =
      projection.thread.rollbackRequestId === undefined
        ? false
        : Option.isSome(outboxOption)
          ? yield* outboxOption.value
              .listByCommandId(projection.thread.rollbackRequestId)
              .pipe(
                Effect.map((effects) =>
                  effects.some(
                    (effect) =>
                      effect.request.type === "provider-thread.rollback" &&
                      (effect.status === "pending" || effect.status === "running"),
                  ),
                ),
              )
          : Option.isSome(sqlOption)
            ? yield* sqlOption.value`
                SELECT 1
                FROM orchestration_v2_effect_outbox
                WHERE command_id = ${projection.thread.rollbackRequestId}
                  AND effect_type = 'provider-thread.rollback'
                  AND status IN ('pending', 'running')
                LIMIT 1
              `.pipe(
                NodeSqliteClient.readOnly,
                Effect.map((rows) => rows.length > 0),
              )
            : false;
    const chainRunIds = providerCrash ? recoveryChainRunIds(source, projection.runs) : [];
    const chainTurnItems = providerCrash
      ? (yield* threads.getThreadRecords(input.threadId, ["turnItems"], {
          turnItemRunIds: chainRunIds,
          turnItemTypes: RECOVERY_PROGRESS_TURN_ITEM_TYPES,
        })).turnItems
      : projection.turnItems;
    let loadedPriorInTurn: Map<RunId, number> | undefined;
    let loadedPriorProgress: Map<RunId, boolean> | undefined;
    if (
      providerCrash &&
      chainRunIds.length > 1 &&
      (input.priorInTurnRetriesByRunId === undefined || input.priorProgressByRunId === undefined)
    ) {
      const priorRunIdSet = new Set(chainRunIds.filter((id) => id !== source.id));
      const priorRuns = projection.runs.filter((run) => priorRunIdSet.has(run.id));
      const priorInTurn = new Map<RunId, number>();
      const priorProgress = new Map<RunId, boolean>();
      if (priorRuns.length > 0 && Option.isSome(outboxOption)) {
        const outbox = outboxOption.value;
        for (const run of priorRuns) {
          const isOwnFailure =
            classifyRecoveryFailure(latestRootProviderFailure(run, chainTurnItems)) !== undefined;
          const candidates = yield* Effect.forEach(
            [`effect:crash-continuation:${run.id}`, `effect:restart-continuation:${run.id}`],
            (effectId) =>
              outbox.get(effectId).pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  () => Effect.succeedNone,
                ),
              ),
          );
          for (const opt of candidates) {
            if (Option.isNone(opt)) continue;
            const effect = opt.value;
            if (
              effect.request.type !== "provider-runtime.continue" ||
              effect.request.sourceRunId !== run.id ||
              effect.request.recovery === undefined
            ) {
              continue;
            }
            const isCrashEffect = effect.id === `effect:crash-continuation:${run.id}`;
            if (!isCrashEffect && !isOwnFailure) continue;
            const attempts = effect.request.recovery.priorInTurnAttempts;
            if (attempts !== undefined && attempts > 0) {
              priorInTurn.set(run.id, Math.max(priorInTurn.get(run.id) ?? 0, attempts));
            }
            if (effect.request.recovery.progressBeforeFailure === true) {
              priorProgress.set(run.id, true);
            }
          }
        }
      } else if (priorRuns.length > 0 && Option.isSome(sqlOption)) {
        const sql = sqlOption.value;
        const priorRunsById = new Map(priorRuns.map((run) => [run.id, run]));
        const effectIds = priorRuns.flatMap((run) => [
          `effect:crash-continuation:${run.id}`,
          `effect:restart-continuation:${run.id}`,
        ]);
        const rows = yield* sql<{
          readonly effect_id: string;
          readonly source_run_id: string | null;
          readonly prior_in_turn_attempts: number | null;
          readonly progress_before_failure: number | boolean | null;
        }>`
          SELECT
            effect_id,
            json_extract(payload_json, '$.sourceRunId') AS source_run_id,
            json_extract(payload_json, '$.recovery.priorInTurnAttempts') AS prior_in_turn_attempts,
            json_extract(payload_json, '$.recovery.progressBeforeFailure') AS progress_before_failure
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${input.threadId}
            AND effect_id IN ${sql.in(effectIds)}
            AND json_extract(payload_json, '$.recovery') IS NOT NULL
        `.pipe(
          NodeSqliteClient.readOnly,
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.succeed([]),
          ),
        );
        for (const row of rows) {
          if (typeof row.source_run_id !== "string") continue;
          const run = priorRunsById.get(row.source_run_id as RunId);
          if (run === undefined) continue;
          const isCrashEffect = row.effect_id === `effect:crash-continuation:${run.id}`;
          if (
            !isCrashEffect &&
            classifyRecoveryFailure(latestRootProviderFailure(run, chainTurnItems)) === undefined
          ) {
            continue;
          }
          if (typeof row.prior_in_turn_attempts === "number" && row.prior_in_turn_attempts > 0) {
            priorInTurn.set(
              run.id,
              Math.max(priorInTurn.get(run.id) ?? 0, row.prior_in_turn_attempts),
            );
          }
          if (row.progress_before_failure === 1 || row.progress_before_failure === true) {
            priorProgress.set(run.id, true);
          }
        }
      }
      loadedPriorInTurn = priorInTurn;
      loadedPriorProgress = priorProgress;
    }
    const priorInTurnRetriesByRunId = input.priorInTurnRetriesByRunId ?? loadedPriorInTurn;
    const priorProgressByRunId = input.priorProgressByRunId ?? loadedPriorProgress;
    const recoveryDecision = providerCrash
      ? evaluateRecoveryBudget({
          sourceRun: source,
          failure: rootFailure,
          runs: projection.runs,
          turnItems: chainTurnItems,
          now,
          ...(input.recovery?.progressBeforeFailure === true
            ? { currentRunMadeProgress: true }
            : {}),
          priorNetworkRetries: input.recovery?.priorInTurnAttempts ?? 0,
          ...(priorInTurnRetriesByRunId !== undefined && priorInTurnRetriesByRunId.size > 0
            ? { priorInTurnRetriesByRunId }
            : {}),
          ...(priorProgressByRunId !== undefined && priorProgressByRunId.size > 0
            ? { priorProgressByRunId }
            : {}),
        })
      : undefined;
    const effectiveKind: RecoveryKind | undefined =
      recoveryDecision?.kind ?? input.recovery?.kind ?? classifyRecoveryFailure(rootFailure);
    const effectiveAttempt =
      recoveryDecision !== undefined
        ? Math.max(recoveryDecision.attempt, input.recovery?.attempt ?? 0)
        : input.recovery?.attempt;
    const effectiveProgress =
      input.recovery?.progressBeforeFailure ?? recoveryDecision?.progressBeforeFailure;
    const metricKind: RecoveryKind = effectiveKind ?? "crash";
    const recordRecoveryOutcome = (
      outcome: "continued" | "exhausted" | "blocked" | "capped" | "stopped" | "superseded",
    ) =>
      isProviderRecovery
        ? Effect.gen(function* () {
            yield* FeatureMetrics.count(FeatureMetrics.providerCrashContinue, {
              provider: crashMetricProvider,
              outcome,
              kind: metricKind,
              ...(effectiveAttempt === undefined
                ? {}
                : { attempt: recoveryAttemptBucket(effectiveAttempt) }),
              ...(effectiveProgress === undefined
                ? {}
                : { progress: effectiveProgress ? "true" : "false" }),
            });
            if (outcome !== "continued") {
              yield* FeatureMetrics.sample(
                FeatureMetrics.providerRecoveryDuration,
                recoveryEpisodeDurationMs(source, projection.runs, now),
                {
                  provider: crashMetricProvider,
                  kind: metricKind,
                  outcome: outcome === "capped" || outcome === "exhausted" ? "exhausted" : outcome,
                },
              );
            }
          })
        : Effect.void;
    const continueBody = Effect.gen(function* () {
      // Unattended provider recovery runs independently of `continueThreadsAfterServerUpdate`.
      if (
        !isProviderRecovery &&
        !resolveProjectSettings(enabled, projection.thread.projectId).settings
          .continueThreadsAfterServerUpdate
      )
        return yield* skip("disabled");
      if (!(
        providerCrash ||
        isRestartContinuationSource(source, projection.providerTurns) ||
        continuationFailedBeforePrompt(source, projection.providerTurns)
      ))
        return yield* skip("source-ineligible");
      const blockReason = restartContinuationBlockReason(
        projection,
        source,
        now,
        isProviderRecovery || isRestartNoteSource(source, projection.providerTurns),
        rollbackPending,
      );
      if (blockReason) {
        yield* recordRecoveryOutcome("blocked");
        return yield* skip(blockReason);
      }
      if (
        projection.runs.some(
          (run) =>
            run.id !== source.id &&
            run.status !== "queued" &&
            !cancelledBeforeStart(run) &&
            runRanAfter(run, source),
        )
      ) {
        yield* recordRecoveryOutcome("superseded");
        return yield* skip("newer-run");
      }
      if (projection.thread.providerInstanceId !== source.providerInstanceId) {
        yield* recordRecoveryOutcome("blocked");
        return yield* skip("provider-changed");
      }
      if (providerCrash && recoveryDecision !== undefined) {
        const exceededAttempt =
          effectiveKind !== undefined &&
          effectiveAttempt !== undefined &&
          effectiveAttempt > MAX_NO_PROGRESS_ATTEMPTS[effectiveKind];
        if (!recoveryDecision.allow || exceededAttempt) {
          yield* Effect.logWarning("Not continuing a failed run whose recovery budget is spent", {
            threadId: input.threadId,
            sourceRunId: input.sourceRunId,
            kind: effectiveKind,
            reason: recoveryDecision.allow ? "exhausted" : recoveryDecision.reason,
          });
          yield* recordRecoveryOutcome(
            !recoveryDecision.allow &&
              (recoveryDecision.reason === "daily_cap" || recoveryDecision.reason === "loop_cap")
              ? "capped"
              : "exhausted",
          );
          return;
        }
      } else if (!isProviderRecovery) {
        // A turn that keeps crashing the server would otherwise restart it forever.
        let chainLength = 0;
        const loopWindowStart =
          DateTime.toEpochMillis(source.completedAt ?? source.requestedAt) -
          CONTINUATION_LOOP_WINDOW_MS;
        for (
          let run: OrchestrationV2Run | undefined = source;
          run?.restartContinuationOfRunId !== undefined && chainLength < MAX_SERVER_RESTART_CHAIN;
          run = projection.runs.find(
            (candidate) => candidate.id === run?.restartContinuationOfRunId,
          )
        ) {
          if (DateTime.toEpochMillis(run.requestedAt) < loopWindowStart) break;
          chainLength += 1;
        }
        if (
          input.processLossCount === undefined
            ? chainLength >= MAX_SERVER_RESTART_CHAIN
            : input.processLossCount > MAX_SERVER_RESTART_CHAIN
        ) {
          return yield* Effect.logWarning("orchestration-v2.restart-continuation.skipped", {
            ...ids,
            reason: "restart-limit",
          });
        }
      }
      if (yield* restartStopRequested(threads.getThreadRecords, projection.thread, source)) {
        yield* recordRecoveryOutcome("stopped");
        return yield* skip("stop-requested");
      }
      const sourceMessage = (yield* threads.getThreadRecords(input.threadId, ["messages"], {
        messageIds: [source.userMessageId],
      })).messages.find((message) => message.id === source.userMessageId);
      if (sourceMessage !== undefined && isNativeMaintenanceCommand(sourceMessage)) {
        yield* recordRecoveryOutcome("blocked");
        return yield* skip("maintenance-command");
      }
      const promptDropped =
        input.recovery?.promptDropped === true || sourceTurn?.promptDropped === true;
      const note = restartContinuationNote(
        source,
        projection.runs,
        projection.providerTurns,
        projection.attempts,
      );
      const noteText =
        note.work.length === 0
          ? undefined
          : restartCancelledBackgroundWorkNote(note.work, input.cause, effectiveKind);
      const baseContinuePrompt =
        input.cause === "provider_exit"
          ? effectiveKind === "network"
            ? NETWORK_CONTINUE_PROMPT
            : effectiveKind === "hang"
              ? HANG_CONTINUE_PROMPT
              : CONTINUE_PROMPT
          : CONTINUE_PROMPT;
      const text =
        promptDropped && sourceMessage !== undefined
          ? noteText !== undefined && source.restartContinuationOfRunId === undefined
            ? `${noteText}\n\n${sourceMessage.text}`
            : sourceMessage.text
          : noteText === undefined
            ? baseContinuePrompt
            : note.settled
              ? noteText
              : `${noteText}\n\n${baseContinuePrompt}`;
      const attachments =
        promptDropped && sourceMessage !== undefined ? sourceMessage.attachments : [];
      const summary =
        input.cause === "provider_exit"
          ? effectiveKind === "network"
            ? note.work.length > 0
              ? "The network connection was interrupted and stopped background work"
              : promptDropped
                ? "The network connection was interrupted and this turn was resent automatically"
                : "The network connection was interrupted and this turn resumed automatically"
            : effectiveKind === "hang"
              ? note.work.length > 0
                ? "The agent runtime stopped responding and stopped background work"
                : promptDropped
                  ? "The agent runtime stopped responding and this turn was resent automatically"
                  : "The agent runtime stopped responding and this turn resumed automatically"
              : note.work.length > 0
                ? "The agent runtime exited and stopped background work"
                : promptDropped
                  ? "The agent process exited unexpectedly and resent this turn"
                  : "The agent process exited unexpectedly and resumed this turn"
          : note.settled
            ? "Onicode restarted and stopped background work"
            : "Onicode restarted and resumed this turn";
      const receipt = yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:restart-continuation:${input.sourceRunId}`),
          threadId: input.threadId,
          messageId,
          text,
          ...(promptDropped && sourceMessage?.context !== undefined
            ? { context: sourceMessage.context }
            : {}),
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary,
            detail: text,
          },
          attachments,
          modelSelection: source.modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
          restartContinuationOfRunId: input.sourceRunId,
        })
        .pipe(
          // Disabled instances, and threads above a policy ceiling, cannot resume; still run success
          // cleanup so delegated children recover without futile retries.
          Effect.tap(({ storedEvents, replayed }) => {
            if (replayed) return skip("command-replayed");
            // A stale command can be accepted with only a metadata update.
            const created = storedEvents.find(
              ({ event }) =>
                event.type === "run.created" &&
                event.payload.restartContinuationOfRunId === source.id,
            );
            if (!created) return skip("no-run-created");
            return Effect.logInfo("orchestration-v2.restart-continuation.dispatched", {
              ...ids,
              runId: created.event.runId,
            });
          }),
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: () =>
              skip("instance-disabled").pipe(Effect.as(undefined)),
            OrchestratorRuntimeModeAboveCeilingError: () =>
              skip("above-ceiling").pipe(Effect.as(undefined)),
          }),
        );
      if (isProviderRecovery) {
        if (receipt === undefined) {
          yield* recordRecoveryOutcome("blocked");
        } else if (
          receipt.replayed !== true &&
          (receipt.storedEvents === undefined ||
            receipt.storedEvents.some((stored) => stored.event.type === "run.created"))
        ) {
          yield* recordRecoveryOutcome("continued");
          const uptimeMs = Math.max(
            0,
            DateTime.toEpochMillis(source.completedAt ?? now) -
              DateTime.toEpochMillis(source.startedAt ?? source.requestedAt),
          );
          yield* FeatureMetrics.sample(FeatureMetrics.providerCrashContinueUptime, uptimeMs, {
            provider: crashMetricProvider,
          });
        }
      }
    });
    if (isProviderRecovery) {
      yield* continueBody.pipe(
        Effect.withSpan("RestartContinuation.continueAfterCrash", {
          attributes: { provider: crashMetricProvider, kind: metricKind },
        }),
      );
    } else {
      yield* continueBody;
    }
  },
  // Declined child continuations still owe parent results; existing continuation runs settle them instead.
  (effect, input) =>
    effect.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.recoverDelegatedTask(input.threadId, { sourceRunId: input.sourceRunId });
        }),
      ),
    ),
);
