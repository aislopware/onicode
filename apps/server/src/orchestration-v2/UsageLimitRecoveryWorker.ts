import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { RunId, ThreadId } from "@onicode/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@onicode/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { increment, poolContinuationsTotal } from "../observability/Metrics.ts";
import { classifyPoolFailureSignal } from "../provider/poolFailureClassifier.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { PoolHealthTracker } from "../provider/PoolHealthTracker.ts";
import { ProviderPoolRouter } from "../provider/ProviderPoolRouter.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@onicode/shared/observability";
import {
  continuationIsClose,
  planPoolContinuation,
  poolContinuationCommand,
  type PoolContinuationPlan,
  settleRunRecovery,
} from "./poolContinuation.ts";
import { CONTINUE_WITHIN_MS } from "./runRecovery.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

const REFUSED_RETRY_MIN_MS = 5_000;
const REFUSED_RETRY_MAX_MS = 5 * 60_000;
/** A run that expired as recovering this long ago is nobody's news any more. */
const SETTLED_WITHIN_MS = 2 * CONTINUE_WITHIN_MS;
/** Plans that leave the resume at a reset to `usageLimitRecovery`. */
const RESUMED_AT_RESET: ReadonlySet<string> = new Set(["resumes-at-reset", "result-reported"]);
/** Usage readings move the same reset by seconds; that is not news. */
const SAME_RESET_MS = 60_000;

// Events that can make a thread a candidate or change its command. The last two end background work.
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
  const poolRouter = Option.getOrUndefined(yield* Effect.serviceOption(ProviderPoolRouter));
  const providerRegistryOption = yield* Effect.serviceOption(ProviderRegistry);
  const healthTrackerOption = yield* Effect.serviceOption(PoolHealthTracker);
  const schedulerOption = yield* Effect.serviceOption(Scheduler.Scheduler);
  const due = DueHint.make();
  /** Whether the last sweep left a run waiting for its thread's background work. */
  let heldByBackgroundWork = false;
  /** Starts that were refused, by command: when to try again. */
  const refused = new Map<string, { readonly count: number; readonly retryAtMs: number }>();
  /** Why each failed run was last left alone, so a reason is logged once. */
  const reported = new Map<RunId, string>();
  const settledChildRuns = new Set<RunId>();

  const invalidateAndKick = due.invalidate.pipe(
    Effect.andThen(
      Option.isSome(schedulerOption)
        ? schedulerOption.value.kick("usage-limit-recovery").pipe(Effect.ignore)
        : Effect.void,
    ),
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) => {
      if (!affectsLimitRecovery(event)) return Effect.void;
      // Clients show this run as recovering until a sweep says otherwise.
      if (event.type === "run.updated" && event.payload.status === "failed") {
        return invalidateAndKick;
      }
      if (event.type === "provider-thread.updated" || event.type === "subagent.updated") {
        return heldByBackgroundWork ? invalidateAndKick : Effect.void;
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

  /** Runs a start once its last refusal's backoff is over. Reports when it may run again. */
  const attempt = Effect.fnUntraced(function* <E, R>(
    key: string,
    threadId: ThreadId,
    nowMs: number,
    start: Effect.Effect<unknown, E, R>,
  ) {
    const previous = refused.get(key);
    if (previous !== undefined && previous.retryAtMs > nowMs) return previous.retryAtMs;
    return yield* start.pipe(
      Effect.map(() => {
        refused.delete(key);
        return null;
      }),
      Effect.catchCause((cause) => {
        const count = (previous?.count ?? 0) + 1;
        const retryAtMs =
          nowMs +
          Math.min(REFUSED_RETRY_MAX_MS, REFUSED_RETRY_MIN_MS * 2 ** Math.min(count - 1, 10));
        if (refused.size > 1_000) refused.clear();
        refused.set(key, { count, retryAtMs });
        return Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
          threadId,
          count,
          cause,
        }).pipe(Effect.as(retryAtMs));
      }),
    );
  });

  const countOutcome = Effect.fnUntraced(function* (
    candidate: ProjectionStore.ProjectionFailoverCandidate,
    outcome: string,
  ) {
    const providers = Option.isSome(providerRegistryOption)
      ? yield* providerRegistryOption.value.getProviders
      : [];
    const driverOf = (instanceId: ProviderInstanceId) =>
      providers.find((provider) => provider.instanceId === instanceId)?.driver;
    yield* increment(poolContinuationsTotal, {
      driver: driverOf(candidate.failedRun.providerInstanceId) ?? "unknown",
      signal: classifyPoolFailureSignal(candidate.failure, candidate.failedAtMs),
      outcome,
    });
  });

  /**
   * Tells clients what became of a run they show as recovering. Writes only news, so a run that
   * was never shown as recovering, or whose reset barely moved, stays as it is.
   */
  const settle = Effect.fnUntraced(
    function* (
      candidate: ProjectionStore.ProjectionFailoverCandidate,
      plan: PoolContinuationPlan,
      nowMs: number,
    ) {
      const runId = candidate.failedRun.id;
      const next = settleRunRecovery(plan, candidate.failedAtMs, nowMs);
      if (next === null) return;
      const last = candidate.runRecovery?.runId === runId ? candidate.runRecovery : undefined;
      // An account that is not loaded yet, as after a restart, takes back no announced resume.
      if (plan.type === "wait" && plan.untilMs === null && last?.waitingUntil != null) return;
      const waitedUntil = last?.waitingUntil ?? null;
      const { waitingUntil } = next;
      if (waitingUntil === null) {
        const old = nowMs - candidate.failedAtMs >= SETTLED_WITHIN_MS;
        if (last === undefined ? old : waitedUntil === null) return;
      } else if (
        waitedUntil !== null &&
        Math.abs(Date.parse(waitedUntil) - Date.parse(waitingUntil)) < SAME_RESET_MS
      ) {
        return;
      }
      yield* orchestrator.settleRunRecovery({ threadId: candidate.id, runId, waitingUntil });
      if (waitingUntil !== null && waitedUntil !== null) return;
      yield* countOutcome(
        candidate,
        waitingUntil !== null
          ? "waiting"
          : plan.type === "start"
            ? "refused"
            : `stopped:${plan.reason}`,
      );
    },
    (effect, candidate) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.pool-continuation.settle-failed", {
            threadId: candidate.id,
            cause,
          }),
        ),
      ),
  );

  /** Whether messages wait behind a failed compaction, after starting them if it is time to. */
  const queueBehind = Effect.fnUntraced(
    function* (threadId: ThreadId, start: boolean) {
      if (!(yield* projections.canStartQueuedRun(threadId))) return "empty" as const;
      if (!start) return "waiting" as const;
      yield* orchestrator.resumeThreadQueue(threadId);
      return (yield* projections.canStartQueuedRun(threadId))
        ? ("waiting" as const)
        : ("started" as const);
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.pool-continuation.queue-failed", {
            threadId,
            cause,
          }).pipe(Effect.as("waiting" as const)),
        ),
      ),
  );

  /** Continues failed runs. Returns the threads a pool resumes itself, and the next wake time. */
  const continueFailedRuns = Effect.fn("UsageLimitRecoveryWorker.continueFailedRuns")(function* (
    now: DateTime.Utc,
    autoResumeLimitedThreads: boolean,
  ) {
    const nowMs = DateTime.toEpochMillis(now);
    const poolResumes = new Set<ThreadId>();
    const nothingToResume = new Set<ThreadId>();
    let started = false;
    let wakeAtMs = Infinity;
    let waitsForBackgroundWork = false;
    for (const candidate of yield* projections.getFailoverCandidates({ now })) {
      const runId = candidate.failedRun.id;
      let plan = yield* planPoolContinuation({
        candidate,
        nowMs,
        autoResumeLimitedThreads,
        router: poolRouter,
        // Read for each thread: the ones started just before count towards an account's load.
        activeRunsByInstance: yield* projections
          .countActiveRunsByProviderInstance()
          .pipe(Effect.orElseSucceed(() => undefined)),
      });
      const { message } = candidate;
      const isCompaction = message !== null && isNativeMaintenanceCommand(message);
      if (
        isCompaction ||
        classifyPoolFailureSignal(candidate.failure, candidate.failedAtMs) === "limit"
      ) {
        nothingToResume.add(candidate.id);
      }
      if (plan.type === "wait" && isCompaction) {
        const queue = yield* queueBehind(candidate.id, plan.reason === "queue-behind-compaction");
        if (queue === "started") {
          started = true;
          continue;
        }
        const startsTooLate =
          !autoResumeLimitedThreads &&
          plan.untilMs !== null &&
          plan.untilMs - candidate.failedAtMs > CONTINUE_WITHIN_MS;
        if (queue === "empty" || startsTooLate) {
          plan = { type: "stop", reason: "maintenance-command" };
        }
      }
      const outcome = plan.type === "start" ? "start" : `${plan.type}:${plan.reason}`;
      if (plan.type !== "start" && reported.get(runId) !== outcome) {
        if (reported.size > 1_000) reported.clear();
        reported.set(runId, outcome);
        yield* Effect.logInfo("orchestration-v2.pool-continuation.not-started", {
          threadId: candidate.id,
          runId,
          instanceId: candidate.failedRun.providerInstanceId,
          outcome,
          untilMs: plan.type === "wait" ? plan.untilMs : null,
        });
      }
      if (plan.type === "wait") {
        if (plan.reason === "background-work") waitsForBackgroundWork = true;
        if (plan.untilMs !== null && plan.untilMs > nowMs) {
          wakeAtMs = Math.min(wakeAtMs, plan.untilMs);
        }
      }
      // `usageLimitRecovery` knows neither the account's state nor how often this request was tried.
      // It resumes only at a named reset: a pinned thread, or a task whose parent has its result.
      if (plan.type === "start" || !RESUMED_AT_RESET.has(plan.reason)) {
        poolResumes.add(candidate.id);
      }
      if (plan.type !== "start") {
        yield* settle(candidate, plan, nowMs);
        // A wait with no known end stops reading as recovering then.
        const expiresAtMs = candidate.failedAtMs + CONTINUE_WITHIN_MS;
        if (plan.type === "wait" && expiresAtMs > nowMs) {
          wakeAtMs = Math.min(wakeAtMs, expiresAtMs);
        }
      }
      // The parent of a delegated task holds the failure back only while a start is close.
      if (
        candidate.isSubagent &&
        candidate.blockedBy !== "parent-ended" &&
        candidate.blockedBy !== "result-reported" &&
        !settledChildRuns.has(runId) &&
        plan.type !== "start" &&
        !continuationIsClose(plan, nowMs)
      ) {
        yield* threads.recoverDelegatedTask(candidate.id, { sourceRunId: runId }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (settledChildRuns.size > 1_000) settledChildRuns.clear();
              settledChildRuns.add(runId);
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.pool-continuation.report-failed", {
              threadId: candidate.id,
              cause,
            }),
          ),
        );
      }
      if (plan.type !== "start") continue;
      const { turnItems } = yield* projections
        .getThreadRecords(candidate.id, ["turnItems"], { turnItemRunIds: [runId] })
        .pipe(Effect.orElseSucceed(() => ({ turnItems: [] })));
      const command = poolContinuationCommand({ candidate, plan, failedRunItems: turnItems });
      const retryAtMs = yield* attempt(
        command.commandId,
        candidate.id,
        nowMs,
        threads.dispatch(command),
      ).pipe(
        // The started run counts from here on, and a refused one frees the slot.
        Effect.ensuring(
          plan.target === undefined || poolRouter === undefined
            ? Effect.void
            : poolRouter.releaseReservation(plan.target.reservationId),
        ),
      );
      if (retryAtMs !== null) {
        wakeAtMs = Math.min(wakeAtMs, retryAtMs);
        yield* settle(candidate, plan, nowMs);
        continue;
      }
      started = true;
      yield* countOutcome(
        candidate,
        plan.target?.sameAccountResume === false ? "moved" : "retried",
      );
      yield* Effect.logInfo("orchestration-v2.pool-continuation.started", {
        threadId: candidate.id,
        runId,
        signal: plan.signal,
        fromInstanceId: candidate.failedRun.providerInstanceId,
        toInstanceId: plan.modelSelection.instanceId,
        attempt: candidate.chain.length,
      });
    }
    heldByBackgroundWork = waitsForBackgroundWork;
    return { poolResumes, nothingToResume, started, wakeAtMs };
  });

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const continued = yield* continueFailedRuns(now, preferences.autoResumeLimitedThreads).pipe(
      // A fault here must not stop limit recovery for the other threads.
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.pool-continuation.sweep-failed", { cause }).pipe(
          Effect.as({
            poolResumes: new Set<ThreadId>(),
            nothingToResume: new Set<ThreadId>(),
            started: true,
            wakeAtMs: Infinity,
          }),
        ),
      ),
    );
    let { started: acted, wakeAtMs } = continued;

    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    for (const thread of candidates) {
      // A plain 429 is retried within minutes, and a compaction left nothing to continue: neither
      // is a limit to snooze or arm a resume for.
      if (continued.nothingToResume.has(thread.id)) continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      // The pool knows whether the account is really back, and which other one is ready first.
      if (command.type === "message.dispatch" && continued.poolResumes.has(thread.id)) continue;
      const retryAtMs = yield* attempt(
        command.commandId,
        thread.id,
        nowMs,
        command.type === "thread.metadata.update" && command.limitRecovery != null
          ? orchestrator.autoArmLimitRecovery({
              commandId: command.commandId,
              threadId: command.threadId,
              limitRecovery: command.limitRecovery,
            })
          : threads.dispatch(command),
      );
      if (retryAtMs === null) acted = true;
      else wakeAtMs = Math.min(wakeAtMs, retryAtMs);
    }
    // A sweep that acted re-checks on the next tick.
    if (acted) return;
    const armedAtMs = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, Math.min(armedAtMs ?? Infinity, wakeAtMs), nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
