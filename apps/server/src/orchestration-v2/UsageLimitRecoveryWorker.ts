import { CommandId, MessageId, type OrchestrationV2Command } from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@onicode/contracts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderPoolRouter } from "../provider/ProviderPoolRouter.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@onicode/shared/observability";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const poolRouterOption = yield* Effect.serviceOption(ProviderPoolRouter);
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry);
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  if (Option.isSome(providerRegistryOption)) {
    yield* forkParked(
      Stream.runForEach(providerRegistryOption.value.streamChanges, () => due.invalidate),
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

    // Opt-in 1-hop pool auto-failover (acts only on confirmed quota failures for Auto threads).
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
        const target = yield* poolRouter.selectFailoverTarget({
          threadId: candidate.id,
          currentSelection: candidate.modelSelection,
          accountRouting: candidate.accountRouting,
          projectId: candidate.projectId,
          limitKind: candidate.limitKind,
          activeRunsByInstance,
        });
        if (target !== null) {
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
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.map((result) => ({
                createdRun: result.storedEvents.some(
                  (stored) => stored.event.type === "run.created",
                ),
                replayed: result.replayed,
              })),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.pool-failover.dispatch-failed", {
                  threadId: candidate.id,
                  targetInstanceId: target.targetInstanceId,
                  cause,
                }).pipe(Effect.as({ createdRun: false, replayed: false })),
              ),
              Effect.ensuring(poolRouter.releaseReservation(target.reservationId)),
            );
          if (outcome.createdRun) {
            acted = true;
            failedOverThreadIds.add(candidate.id);
            if (!outcome.replayed) {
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
