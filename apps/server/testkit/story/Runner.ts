import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  ProjectId,
  ProviderInstanceId,
  type ProviderSessionId,
  type ThreadId,
} from "@onicode/contracts";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Quiescence from "@onicode/shared/Quiescence";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../../src/persistence/Sqlite.ts";
import * as PreviewAgentActivity from "../../src/preview/PreviewAgentActivity.ts";
import * as EffectWorker from "../../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as RunExecutionService from "../../src/orchestration-v2/RunExecutionService.ts";
import * as ProviderReplayHarness from "../ProviderReplayHarness.ts";
import * as Calls from "./Calls.ts";
import { isRecord, testRegex } from "./Match.ts";
import { makeProviderOps, type ProviderOps } from "./ProviderOps.ts";
import { describeStep, renderReport, StepFailed, type StepReport, StoryFailure } from "./Report.ts";
import type { Step, Steps } from "./Step.ts";
import * as StubAdapter from "./StubAdapter.ts";
import { type CommandContext, projectionOf } from "./ThreadCommands.ts";

/** Real time a step may take before the story fails with a report instead of hanging. */
const STEP_TIMEOUT = "5 seconds";
/**
 * Provider events reach the server through untracked stream fibers, so idle is only trusted
 * after this many scheduler turns pass with no new work.
 */
const QUIET_TURNS = 16;

export interface StoryOptions extends Pick<
  ProviderReplayHarness.ProviderReplayLayerOptions,
  | "threadGroupsEnabled"
  | "continueThreadsAfterServerUpdate"
  | "responseStreamingMode"
  | "wrapProjectionStore"
> {
  readonly name?: string;
  readonly defaultModel?: ModelSelection;
  readonly onBaselineCapture?: (threadId: ThreadId) => Effect.Effect<void>;
}

export interface StoryRunner<Key extends string> {
  (...steps: ReadonlyArray<Steps>): Effect.Effect<void, StoryFailure>;
  /** Operation tokens bound to one provider instance, e.g. `story.providers.claude.startTurn`. */
  readonly providers: { readonly [K in Key]: ProviderOps };
}

type StepOutcome =
  | { readonly _tag: "Accepted" }
  | { readonly _tag: "Rejected"; readonly error: Orchestrator.OrchestratorV2Error };

const rejectionText = (error: Orchestrator.OrchestratorV2Error) =>
  "cause" in error && error.cause !== undefined
    ? `${error.message} (${String(error.cause)})`
    : error.message;

const run = Effect.fn("Story.run")(function* (
  {
    name,
    defaultModel,
    onBaselineCapture,
    providers,
    ...harnessOptions
  }: StoryOptions & {
    readonly providers: ReadonlyArray<readonly [string, StubAdapter.StoryProviderConfig]>;
  },
  input: ReadonlyArray<Steps>,
) {
  const storyName = name ?? "story";
  const steps: ReadonlyArray<Step> = input.flat();
  const quiescence = Quiescence.makeController();
  const activeConsumersBySession = new Map<ProviderSessionId, number>();
  const pendingEventAcks = new Map<
    ProviderAdapter.ProviderAdapterEvent,
    { readonly sessionId: ProviderSessionId; readonly done: Deferred.Deferred<void> }
  >();
  const eventObserver: RunExecutionService.ProviderEventObserverShape = {
    onStart: (providerSessionId) => {
      activeConsumersBySession.set(
        providerSessionId,
        (activeConsumersBySession.get(providerSessionId) ?? 0) + 1,
      );
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        const remaining = (activeConsumersBySession.get(providerSessionId) ?? 1) - 1;
        if (remaining > 0) {
          activeConsumersBySession.set(providerSessionId, remaining);
          return;
        }
        activeConsumersBySession.delete(providerSessionId);
        for (const [event, pending] of pendingEventAcks) {
          if (pending.sessionId === providerSessionId) {
            pendingEventAcks.delete(event);
            Deferred.doneUnsafe(pending.done, Exit.void);
          }
        }
      };
    },
    onHandled: (event) => {
      const pending = pendingEventAcks.get(event);
      if (pending !== undefined) {
        pendingEventAcks.delete(event);
        Deferred.doneUnsafe(pending.done, Exit.void);
        return;
      }
      // Middleware such as ProviderSessionManager's stalled-retry rewrite can replace the event
      // object while keeping the turn's type/thread/turn identity (rewriting interrupted -> failed).
      if (event.type === "turn.terminal" || event.type === "provider_turn.updated") {
        const turnId =
          event.type === "turn.terminal" ? event.providerTurnId : event.providerTurn.id;
        const threadId =
          event.type === "turn.terminal"
            ? event.providerThreadId
            : event.providerTurn.providerThreadId;
        for (const [queued, entry] of pendingEventAcks) {
          if (queued.type !== event.type) continue;
          const queuedTurnId =
            queued.type === "turn.terminal" ? queued.providerTurnId : queued.providerTurn.id;
          const queuedThreadId =
            queued.type === "turn.terminal"
              ? queued.providerThreadId
              : queued.providerTurn.providerThreadId;
          const statusMatches =
            event.type === "turn.terminal" && queued.type === "turn.terminal"
              ? queued.status === event.status ||
                ((queued.status === "interrupted" || queued.status === "cancelled") &&
                  event.status === "failed")
              : event.type === "provider_turn.updated" && queued.type === "provider_turn.updated"
                ? queued.providerTurn.status === event.providerTurn.status ||
                  ((queued.providerTurn.status === "interrupted" ||
                    queued.providerTurn.status === "cancelled") &&
                    event.providerTurn.status === "failed")
                : false;
          if (queuedTurnId === turnId && queuedThreadId === threadId && statusMatches) {
            pendingEventAcks.delete(queued);
            Deferred.doneUnsafe(entry.done, Exit.void);
            return;
          }
        }
      }
    },
    ...(onBaselineCapture === undefined
      ? {}
      : {
          onBaselineCapture: (threadId) => quiescence.tracker.waiting(onBaselineCapture(threadId)),
        }),
  };
  const calls = Calls.make(quiescence.tracker);
  const turns = new Map<ThreadId, StubAdapter.StubTurn>();
  const adapters = providers.map(([key, config]) =>
    StubAdapter.make({ key, config, calls, turns }),
  );
  const continuationKeys = providers.some(([, config]) => config.continuationKey !== undefined)
    ? Object.fromEntries(
        providers.flatMap(([key, config]) =>
          config.continuationKey === undefined ? [] : [[key, config.continuationKey]],
        ),
      )
    : undefined;

  const layerDatabase = SqlitePersistence.layerMemory;
  const runtime = yield* Layer.build(
    Layer.merge(
      layerDatabase,
      ProviderReplayHarness.layerWithRegistry(
        { name: storyName },
        ProviderAdapterRegistry.layerFromAdapters(
          adapters,
          continuationKeys === undefined ? undefined : { continuationKeys },
        ),
        // Stories drive the effect worker one claim at a time instead of running its daemon.
        {
          ...harnessOptions,
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          settings: {
            providerInstances: Object.fromEntries(
              adapters.map(({ instanceId, driver }) => [instanceId, { driver, enabled: true }]),
            ),
          },
        },
      ),
    ).pipe(
      Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)),
      Layer.provide(Layer.succeed(RunExecutionService.ProviderEventObserver, eventObserver)),
    ),
  ).pipe(Effect.orDie);
  const orchestrator = Context.get(runtime, Orchestrator.OrchestratorV2);
  const eventSink = Context.get(runtime, EventSink.EventSinkV2);
  const worker = Context.get(runtime, EffectWorker.OrchestrationEffectWorkerV2);
  const recovery = Context.get(
    runtime,
    ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService,
  );
  const sql = Context.get(runtime, SqlClient.SqlClient);
  const previewActivity = Context.get(runtime, PreviewAgentActivity.PreviewAgentActivity);

  const recorded: Array<OrchestrationV2StoredEvent> = [];
  let recordedSignal = Deferred.makeUnsafe<void>();
  yield* eventSink.stream({ afterSequence: 0 }).pipe(
    Stream.runForEach((stored) =>
      Effect.sync(() => {
        recorded.push(stored);
        Deferred.doneUnsafe(recordedSignal, Exit.void);
        recordedSignal = Deferred.makeUnsafe<void>();
      }),
    ),
    Effect.orDie,
    Effect.forkScoped,
  );
  const awaitRecorded = Effect.fn("Story.awaitRecorded")(function* (
    afterSequence: number,
    matches: (event: OrchestrationV2DomainEvent) => boolean,
  ) {
    while (!recorded.some((stored) => stored.sequence > afterSequence && matches(stored.event))) {
      yield* Deferred.await(recordedSignal);
    }
  });

  const aliases = new Map<string, ThreadId>();
  const resolve = (threadId: ThreadId) => aliases.get(threadId) ?? threadId;
  const touched = new Set<ThreadId>();
  let commandSeq = 0;
  let messageSeq = 0;
  const commandContext: CommandContext = {
    orchestrator,
    defaultModel: defaultModel ?? {
      instanceId: ProviderInstanceId.make(providers[0]?.[0] ?? "codex"),
      model: "test-model",
    },
    defaultProjectId: ProjectId.make(`project:${storyName}`),
    nextCommandId: (prefix) => CommandId.make(`${storyName}:${prefix}:${++commandSeq}`),
    nextMessageId: (prefix) => MessageId.make(`${storyName}:${prefix}:${++messageSeq}`),
  };

  const workers = yield* FiberSet.make<void, never>();
  let workerFailure: string | undefined;
  const startWorker = Effect.suspend(() => {
    const handoff = quiescence.tracker.enqueue();
    return FiberSet.run(
      workers,
      quiescence.tracker.busy(Effect.sync(handoff).pipe(Effect.andThen(worker.runOnce()))).pipe(
        Effect.provideService(Quiescence.Quiescence, quiescence.tracker),
        Effect.provideService(RunExecutionService.ProviderEventObserver, eventObserver),
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (!Cause.hasInterruptsOnly(cause)) workerFailure ??= String(Cause.squash(cause));
          }),
        ),
        Effect.ensuring(Effect.sync(handoff)),
      ),
    );
  });

  const claimable = Effect.gen(function* () {
    const next = yield* worker.nextClaimableAt().pipe(Effect.orDie);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    return Option.isSome(next) && DateTime.toEpochMillis(next.value) <= now;
  });
  const quiet = Effect.gen(function* () {
    const before = yield* eventSink.latestSequence().pipe(Effect.orDie);
    for (let turn = 0; turn < QUIET_TURNS; turn += 1) {
      yield* Effect.yieldNow;
      if (!quiescence.isIdle()) return false;
    }
    const after = yield* eventSink.latestSequence().pipe(Effect.orDie);
    return before === after && !(yield* claimable);
  });
  /** Runs due outbox effects until each finished or parked on the provider and nothing is due. */
  const settle = Effect.gen(function* () {
    for (;;) {
      if (workerFailure !== undefined) {
        return yield* new StepFailed({ message: `an outbox effect failed: ${workerFailure}` });
      }
      if (yield* claimable) yield* startWorker;
      yield* quiescence.awaitIdle;
      if (workerFailure === undefined && (yield* quiet)) return;
    }
  });

  let lastOutcome: StepOutcome | undefined;
  let unasserted: { readonly step: number; readonly error: string } | undefined;

  const execute = Effect.fn("Story.execute")(function* (step: Step, index: number) {
    if (unasserted !== undefined && step._tag !== "Rejected") {
      return yield* new StepFailed({
        message: `step ${unasserted.step} was rejected with ${unasserted.error}, which no step asserts`,
      });
    }
    switch (step._tag) {
      case "When": {
        for (const builder of step.commands) {
          const threadId = resolve(builder.threadId);
          touched.add(threadId);
          const command =
            builder.peerId === undefined
              ? yield* builder.build(commandContext, threadId)
              : yield* builder.build(commandContext, threadId, resolve(builder.peerId));
          const result = yield* orchestrator.dispatch(command).pipe(Effect.result);
          if (result._tag === "Success") {
            lastOutcome = { _tag: "Accepted" };
            const bound = builder.bindAlias?.(result.success.storedEvents);
            if (bound !== undefined) {
              aliases.set(bound.alias, bound.threadId);
              touched.add(bound.threadId);
            }
          } else {
            lastOutcome = { _tag: "Rejected", error: result.failure };
            unasserted = { step: index, error: rejectionText(result.failure) };
            break;
          }
        }
        return yield* settle;
      }
      case "Rejected": {
        if (lastOutcome?._tag !== "Rejected") {
          return yield* new StepFailed({
            message: "expected the last command to be rejected",
            expected: step.errorTag,
            actual: lastOutcome === undefined ? "no command sent" : "accepted",
          });
        }
        const { error } = lastOutcome;
        const text = rejectionText(error);
        if (
          error._tag !== step.errorTag ||
          (step.message !== undefined && !testRegex(step.message, text))
        ) {
          return yield* new StepFailed({
            message: `unexpected rejection: ${text}`,
            expected: describeStep(step),
            actual: `${error._tag} ${text}`,
          });
        }
        unasserted = undefined;
        return;
      }
      case "Call": {
        const args =
          isRecord(step.args) && typeof step.args.threadId === "string"
            ? { ...step.args, threadId: aliases.get(step.args.threadId) ?? step.args.threadId }
            : step.args;
        return yield* calls.check(step.op, args);
      }
      case "Answer": {
        yield* step.answer(calls);
        return yield* settle;
      }
      case "Emit": {
        const threadId = resolve(step.event.threadId);
        touched.add(threadId);
        const turn = turns.get(threadId);
        if (turn === undefined) {
          return yield* new StepFailed({ message: `no turn has started on ${threadId}` });
        }
        const built = yield* step.event.build(turn, {
          orchestrator,
          nextMessageId: commandContext.nextMessageId,
        });
        const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
        const acks: Array<Deferred.Deferred<void>> = [];
        if (
          built.events.length > 0 &&
          (activeConsumersBySession.get(turn.providerSessionId) ?? 0) > 0
        ) {
          for (const event of built.events) {
            const done = Deferred.makeUnsafe<void>();
            pendingEventAcks.set(event, { sessionId: turn.providerSessionId, done });
            acks.push(done);
          }
        }
        yield* Queue.offerAll(turn.session, built.events);
        if (built.end === "eof") yield* Queue.end(turn.session);
        else if (built.end !== undefined) yield* Queue.fail(turn.session, built.end);
        for (const ack of acks) {
          yield* Deferred.await(ack);
        }
        if (built.ingested !== undefined) yield* awaitRecorded(afterSequence, built.ingested);
        return yield* settle;
      }
      case "Projection": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const projection = yield* projectionOf(orchestrator, threadId);
        return yield* Effect.tryPromise({
          try: async () => {
            await step.check(projection);
          },
          catch: (cause) =>
            new StepFailed({
              message: cause instanceof Error ? cause.message : String(cause),
              label: threadId,
            }),
        });
      }
      case "Shell": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const shell = yield* orchestrator
          .getThreadShell(threadId)
          .pipe(Effect.mapError((cause) => new StepFailed({ message: cause.message })));
        if (shell === null) {
          return yield* new StepFailed({ message: `no shell for ${threadId}`, label: threadId });
        }
        const index = yield* orchestrator
          .listActiveShellIndex()
          .pipe(Effect.mapError((cause) => new StepFailed({ message: cause.message })));
        const entry = index.find((candidate) => candidate.id === threadId);
        return yield* Effect.try({
          try: () => step.check(shell, entry === undefined ? null : { mayBeLive: entry.mayBeLive }),
          catch: (cause) =>
            new StepFailed({
              message: cause instanceof Error ? cause.message : String(cause),
              label: threadId,
            }),
        });
      }
      case "Events": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const stored = yield* eventSink
          .stream({ threadId, throughSequence: Number.MAX_SAFE_INTEGER })
          .pipe(Stream.runCollect, Effect.orDie);
        const events = stored.map(({ event }) => event);
        return yield* Effect.tryPromise({
          try: async () => {
            await step.check(events);
          },
          catch: (cause) =>
            new StepFailed({
              message: cause instanceof Error ? cause.message : String(cause),
              label: threadId,
            }),
        });
      }
      case "Runs": {
        const threadId = resolve(step.threadId);
        touched.add(threadId);
        const projection = yield* projectionOf(orchestrator, threadId);
        const actual = projection.runs.map((run) =>
          run.queueHeld === true ? `${run.status}:held` : run.status,
        );
        if (
          actual.length !== step.expected.length ||
          actual.some((status, i) => status !== step.expected[i])
        ) {
          return yield* new StepFailed({
            message: `${threadId} runs mismatch`,
            label: threadId,
            expected: `[${step.expected.join(", ")}]`,
            actual: `[${actual.join(", ")}]`,
          });
        }
        return;
      }
      case "Absent": {
        const threadId = resolve(step.threadId);
        const result = yield* orchestrator.getThreadProjection(threadId).pipe(Effect.result);
        if (result._tag === "Success") {
          return yield* new StepFailed({
            message: `${threadId} exists but was expected to be absent`,
            label: threadId,
          });
        }
        if (
          result.failure._tag !== "OrchestratorProjectionError" ||
          !/ThreadNotFound/.test(String(result.failure.cause))
        ) {
          return yield* new StepFailed({
            message: `unexpected projection error for ${threadId}: ${result.failure.message}`,
            label: threadId,
          });
        }
        return;
      }
      case "BrowserFocus": {
        const threadId = resolve(step.threadId);
        const active = yield* previewActivity.active(threadId);
        if (active !== step.expected) {
          return yield* new StepFailed({
            message: `${threadId} browser focus mismatch`,
            label: threadId,
            expected: String(step.expected),
            actual: String(active),
          });
        }
        return;
      }
      case "ResumeQueuedRuns": {
        yield* orchestrator.resumeQueuedRuns.pipe(
          Effect.mapError((cause) => new StepFailed({ message: cause.message })),
        );
        return yield* settle;
      }
      case "Advance": {
        yield* TestClock.adjust(step.by);
        return yield* settle;
      }
      case "Reconcile": {
        if (step.abortInFlightCalls) {
          const unchecked = calls.pending().filter((pending) => !pending.checked);
          if (unchecked.length > 0) {
            return yield* new StepFailed({
              message: `check in-flight calls before aborting them: ${unchecked.map(Calls.describeCall).join(", ")}`,
            });
          }
          yield* FiberSet.clear(workers);
        }
        yield* recovery
          .reconcile(step.trigger)
          .pipe(Effect.mapError((cause) => new StepFailed({ message: cause.message })));
        if (step.trigger === "startup") yield* orchestrator.recoverDelegatedTasks;
        return yield* settle;
      }
    }
  });

  const watchdog = TestClock.withLive(Effect.sleep(STEP_TIMEOUT)).pipe(
    Effect.andThen(
      Effect.fail(
        new StepFailed({ message: `the step did not finish within ${STEP_TIMEOUT} of real time` }),
      ),
    ),
  );

  const endOfStoryProblems = Effect.gen(function* () {
    const problems: Array<string> = [];
    if (unasserted !== undefined) {
      problems.push(
        `step ${unasserted.step} was rejected with ${unasserted.error}, which no step asserts`,
      );
    }
    const pending = calls.pending();
    if (pending.length > 0) {
      problems.push(`unanswered provider calls: ${pending.map(Calls.describeCall).join(", ")}`);
    }
    const failed = yield* sql<{
      readonly effect_type: string;
      readonly status: string;
      readonly attempt_count: number;
      readonly last_error: string | null;
    }>`
      SELECT effect_type, status, attempt_count, last_error
      FROM orchestration_v2_effect_outbox
      WHERE status = 'failed'
         OR (status != 'cancelled' AND attempt_count > 0 AND last_error IS NOT NULL)
    `.pipe(Effect.orDie);
    if (failed.length > 0) {
      problems.push(
        `failed outbox effects: ${failed
          .map(
            (row) =>
              `${row.effect_type} [${row.status}, attempts=${row.attempt_count}] (${row.last_error ?? "unknown"})`,
          )
          .join(", ")}`,
      );
    }
    return problems;
  });

  let current: number | undefined;
  const report = Effect.fn("Story.report")(function* (failure: StepFailed) {
    const failedStep = current;
    const reports: Array<StepReport> = steps.map((step, i) => ({
      step: i + 1,
      kind: step._tag,
      status:
        failedStep === undefined || i + 1 < failedStep
          ? "passed"
          : i + 1 === failedStep
            ? "failed"
            : "not-run",
      summary: describeStep(step),
    }));
    const events: Record<string, Array<string>> = Object.fromEntries(
      Array.from(touched, (threadId) => [
        threadId,
        recorded
          .filter((stored) => stored.event.threadId === threadId)
          .map((stored) => stored.event.type),
      ]),
    );
    const reason =
      failedStep === undefined ? failure.message : `step ${failedStep}: ${failure.message}`;
    const rendered = renderReport({
      failure,
      failedStep,
      steps: reports,
      events,
      pendingCalls: calls.pending().map(Calls.describeCall),
      quiescence: quiescence.snapshot(),
    });
    return yield* new StoryFailure({
      step: failedStep ?? steps.length,
      reason,
      message: `${reason}\n${rendered}`,
      steps: reports,
      events,
    });
  });

  return yield* Effect.gen(function* () {
    for (const [index, step] of steps.entries()) {
      current = index + 1;
      yield* Effect.raceFirst(
        execute(step, current).pipe(
          Effect.catchDefect((defect) =>
            Effect.fail(new StepFailed({ message: `defect: ${String(defect)}` })),
          ),
        ),
        watchdog,
      );
    }
    current = undefined;
    const problems = yield* endOfStoryProblems;
    if (problems.length > 0) {
      return yield* new StepFailed({ message: problems.join("\n") });
    }
  }).pipe(Effect.catchTags({ StepFailed: report }));
});

const defaultProviders = { codex: { driver: "codex" } } as const;

/** Builds a story runner: `story(...steps)` runs the steps against a fresh in-memory server. */
export function make<
  const Providers extends Readonly<Record<string, StubAdapter.StoryProviderConfig>>,
>(
  options: StoryOptions & { readonly providers: Providers },
): StoryRunner<Extract<keyof Providers, string>>;
export function make(options?: StoryOptions): StoryRunner<"codex">;
export function make(
  options: StoryOptions & {
    readonly providers?: Readonly<Record<string, StubAdapter.StoryProviderConfig>>;
  } = {},
): StoryRunner<string> {
  const providers = Object.entries(options.providers ?? defaultProviders);
  const story = (...steps: ReadonlyArray<Steps>) =>
    Effect.scoped(run({ ...options, providers }, steps));
  return Object.assign(story, {
    providers: Object.fromEntries(
      providers.map(([key]) => [key, makeProviderOps(ProviderInstanceId.make(key))]),
    ),
  });
}
