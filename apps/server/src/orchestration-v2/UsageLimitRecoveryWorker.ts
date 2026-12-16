import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { CommandId, MessageId, type OrchestrationV2DomainEvent } from "@onicode/contracts";
import { buildFailoverContinuationPrompt } from "@onicode/provider-core/server/handoffBudget";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PoolHealthTracker } from "../provider/PoolHealthTracker.ts";
import { classifyPoolFailureSignal } from "../provider/poolFailureClassifier.ts";
import { ProviderPoolRouter } from "../provider/ProviderPoolRouter.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@onicode/shared/observability";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command (including background-task
// drain on `provider-thread.updated` / `subagent.updated` so held failovers wake immediately — D10).
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  event.type === "provider-thread.updated" ||
  event.type === "subagent.updated" ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const poolRouterOption = yield* Effect.serviceOption(ProviderPoolRouter);
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry);
  const healthTrackerOption = yield* Effect.serviceOption(PoolHealthTracker);
  const schedulerOption = yield* Effect.serviceOption(Scheduler.Scheduler);
  const due = DueHint.make();

  const invalidateAndKick = due.invalidate.pipe(
    Effect.andThen(
      Option.isSome(schedulerOption)
        ? (schedulerOption.value.kick?.("usage-limit-recovery") ?? Effect.void).pipe(Effect.ignore)
        : Effect.void,
    ),
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      if (!affectsLimitRecovery(event)) return Effect.void;
      // Background task / subagent drain immediately wakes any held failover candidate (<50ms).
      if (event.type === "provider-thread.updated" || event.type === "subagent.updated") {
        return invalidateAndKick;
      }
      return due.invalidate;
    }),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => invalidateAndKick));
  if (Option.isSome(providerRegistryOption)) {
    yield* forkParked(
      Stream.runForEach(providerRegistryOption.value.streamChanges, () => due.invalidate),
    );
  }
  if (Option.isSome(healthTrackerOption)) {
    yield* forkParked(
      Stream.runForEach(healthTrackerOption.value.streamChanges, () => invalidateAndKick),
    );
  }

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    let acted = false;
    let earliestPoolWakeMs = Infinity;
    const failedOverThreadIds = new Set<string>();

    // Multi-hop pool auto-failover & same-account pool recovery (handles confirmed quota,
    // escalated throttle/unknown 429s, auth expiry, and non-outage 5xx/crash).
    if (Option.isSome(poolRouterOption)) {
      const poolRouter = poolRouterOption.value;
      const failoverCandidates = yield* projections.getFailoverCandidates({ now });
      const activeRunsByInstance =
        failoverCandidates.length > 0
          ? yield* projections
              .countActiveRunsByProviderInstance()
              .pipe(Effect.orElseSucceed(() => undefined))
          : undefined;

      for (const candidate of failoverCandidates) {
        if (candidate.hasPendingBackgroundTasks) continue;
        // Distinguish automatic limit-recovery snooze (set to the failed account's own reset)
        // from manual user snooze so snoozeLimitedThreads never blocks an earlier pool reset.
        const isAutoLimitSnooze =
          candidate.limitRecovery?.runId === candidate.latestRunId &&
          candidate.snoozedUntil != null &&
          DateTime.formatIso(candidate.snoozedUntil) === candidate.limitRecovery.resetAt;
        if (
          !isAutoLimitSnooze &&
          candidate.snoozedUntil != null &&
          DateTime.toEpochMillis(candidate.snoozedUntil) > nowMs
        ) {
          earliestPoolWakeMs = Math.min(
            earliestPoolWakeMs,
            DateTime.toEpochMillis(candidate.snoozedUntil),
          );
          continue;
        }

        const failureKind =
          candidate.failureClass !== undefined
            ? classifyPoolFailureSignal({
                class: candidate.failureClass,
                code: candidate.failureCode ?? null,
                message: candidate.failureMessage ?? "",
                limitKind: candidate.limitKind,
                ...(candidate.failureVerificationUrl === undefined
                  ? {}
                  : { verificationUrl: candidate.failureVerificationUrl }),
              })
            : candidate.limitKind === "quota"
              ? "quota_hard"
              : candidate.limitKind === "throttle"
                ? "throttle"
                : "unknown_limit";
        if (failureKind === null) continue;

        const target = yield* poolRouter.selectFailoverTarget({
          threadId: candidate.id,
          currentSelection: candidate.modelSelection,
          accountRouting: candidate.accountRouting,
          projectId: candidate.projectId,
          limitKind: candidate.limitKind,
          failureKind,
          ...(candidate.visitedInstanceIds !== undefined
            ? { visitedInstanceIds: new Set(candidate.visitedInstanceIds) }
            : {}),
          ...(candidate.hopsSoFar !== undefined ? { hopsSoFar: candidate.hopsSoFar } : {}),
          allowSameInstance: preferences.autoResumeLimitedThreads,
          failedRunCompletedAtMs: DateTime.toEpochMillis(
            candidate.latestRunCompletedAt ?? candidate.updatedAt,
          ),
          activeRunsByInstance,
        });

        if (target !== null) {
          // Build deterministic working-state continuation packet (U4) for cross-account moves;
          // same-account resume keeps the concise continuation text.
          let continuationText = "Continue where you left off.";
          if (!target.sameAccountResume) {
            const failedRunContext = yield* projections
              .getThreadRecords(candidate.id, ["turnItems"], {
                turnItemRunIds: [candidate.latestRunId],
              })
              .pipe(Effect.orElseSucceed(() => null));
            const latestTodo = failedRunContext?.turnItems.findLast(
              (item): item is Extract<typeof item, { readonly type: "todo_list" }> =>
                item.type === "todo_list",
            );
            if (failedRunContext !== null) {
              const isVerificationRequired =
                candidate.failureCode === "VALIDATION_REQUIRED" ||
                candidate.failureVerificationUrl !== undefined;
              continuationText = buildFailoverContinuationPrompt({
                failedInstanceId: candidate.modelSelection.instanceId,
                reason:
                  failureKind === "auth_broken"
                    ? isVerificationRequired
                      ? "account verification required"
                      : "authentication expired"
                    : failureKind === "provider_5xx" || failureKind === "spawn_crash"
                      ? "provider error"
                      : "usage limit reached",
                failedRunItems: failedRunContext.turnItems,
                latestTodoList: latestTodo,
                worktreePath: failedRunContext.thread.worktreePath,
              });
            }
          }

          const failoverKey = `pool-failover:${candidate.id}:${candidate.latestRunId}`;
          const outcome = yield* threads
            .dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(failoverKey),
              messageId: MessageId.make(failoverKey),
              threadId: candidate.id,
              modelSelection: target.targetModelSelection,
              accountRouting: candidate.accountRouting,
              failoverContinuationOfRunId: candidate.latestRunId,
              text: continuationText,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.flatMap((result) => {
                const createdRunEvent = result.storedEvents.find(
                  (stored) => stored.event.type === "run.created",
                );
                const createdRunId =
                  createdRunEvent?.event.type === "run.created"
                    ? createdRunEvent.event.payload?.id
                    : undefined;
                // Bind reservation to a freshly created run; release on replay/no-op.
                const bindOrRelease =
                  createdRunId !== undefined && !result.replayed
                    ? poolRouter.bindReservationToRun(target.reservationId, createdRunId)
                    : poolRouter.releaseReservation(target.reservationId);
                return bindOrRelease.pipe(
                  Effect.as({
                    createdRun: createdRunEvent !== undefined,
                    replayed: result.replayed,
                  }),
                );
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.pool-failover.dispatch-failed", {
                  threadId: candidate.id,
                  targetInstanceId: target.targetInstanceId,
                  cause,
                }).pipe(
                  Effect.andThen(poolRouter.releaseReservation(target.reservationId)),
                  Effect.as({ createdRun: false, replayed: false }),
                ),
              ),
            );
          if (outcome.createdRun) {
            acted = true;
            failedOverThreadIds.add(candidate.id);
            if (!outcome.replayed && !target.sameAccountResume) {
              yield* poolRouter.recordFailoverHop({
                threadId: candidate.id,
                fromInstanceId: candidate.modelSelection.instanceId,
                toInstanceId: target.targetInstanceId,
                fromZone: target.fromZone,
                toZone: target.toZone,
              });
            }
          }
        } else {
          // All pool members exhausted: schedule wake at the pool's earliest reset timestamp.
          const earliest = yield* poolRouter.earliestResetForPool({
            currentInstanceId: candidate.modelSelection.instanceId,
            model: candidate.modelSelection.model,
            accountRouting: candidate.accountRouting,
            projectId: candidate.projectId,
          });
          if (earliest !== null) {
            const resetMs = Date.parse(earliest.resetsAt);
            if (Number.isFinite(resetMs) && resetMs > nowMs) {
              earliestPoolWakeMs = Math.min(earliestPoolWakeMs, resetMs);
            }
          }
        }
      }
    }

    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    for (const thread of candidates) {
      if (failedOverThreadIds.has(thread.id)) continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    const nextWakeAt = Math.min(wakeAt ?? Infinity, earliestPoolWakeMs);
    yield* due.record(readVersion, nextWakeAt, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
