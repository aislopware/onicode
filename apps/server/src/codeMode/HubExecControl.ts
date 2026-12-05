import {
  type ExecId,
  type ExecJournal,
  oniError,
  type OniError,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export type ExecStopCause =
  | "interrupted"
  | "steer_now"
  | "stop"
  | "archive"
  | "delete"
  | "rollback"
  | "shutdown"
  | "deadline";

export type HubExecEvent =
  | {
      readonly _tag: "ExecEnded";
      readonly threadId: ThreadId;
      readonly execId: ExecId;
      readonly cause: ExecStopCause | "completed";
    }
  | {
      readonly _tag: "ThreadEnded";
      readonly threadId: ThreadId;
      readonly cause: "stop" | "archive" | "delete" | "shutdown";
    };

export interface LaunchInput {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** What the exec called, kept when its result never reaches the model. */
  readonly journal?: (() => ExecJournal) | undefined;
}

interface ExecEntry {
  readonly input: LaunchInput;
  cause: ExecStopCause | undefined;
  readonly ended: Deferred.Deferred<void>;
}

const THREAD_END_CAUSES: ReadonlySet<ExecStopCause> = new Set([
  "stop",
  "archive",
  "delete",
  "shutdown",
]);

export class HubExecControl extends Context.Service<
  HubExecControl,
  {
    /** Forks the exec, owned by this service's scope; returns its join. */
    readonly launch: <A>(
      input: LaunchInput,
      exec: Effect.Effect<A, OniError, Scope.Scope>,
    ) => Effect.Effect<Effect.Effect<A, OniError>>;
    /** Returns once the exec has ended. */
    readonly stop: (execId: ExecId, cause: ExecStopCause) => Effect.Effect<void>;
    readonly stopForeground: (threadId: ThreadId, cause: ExecStopCause) => Effect.Effect<void>;
    readonly stopThread: (threadId: ThreadId, cause: ExecStopCause) => Effect.Effect<void>;
    readonly hasForegroundExec: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly hasActiveExec: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** The last exec's journal when its result never reached the model; cleared on read. */
    readonly journal: (threadId: ThreadId) => Effect.Effect<ExecJournal | undefined>;
    readonly clearJournal: (threadId: ThreadId) => Effect.Effect<void>;
    readonly events: Stream.Stream<HubExecEvent>;
  }
>()("onicode/codeMode/HubExecControl") {}

const make = Effect.gen(function* () {
  const fibers = yield* FiberMap.make<ExecId>();
  const events = yield* PubSub.unbounded<HubExecEvent>();
  const entries = new Map<ExecId, ExecEntry>();
  const journals = new Map<ThreadId, ExecJournal>();

  const stop = Effect.fn("HubExecControl.stop")(function* (execId: ExecId, cause: ExecStopCause) {
    const entry = entries.get(execId);
    if (entry === undefined) return;
    entry.cause ??= cause;
    yield* FiberMap.remove(fibers, execId);
    yield* Deferred.await(entry.ended);
  });

  const execsOf = (threadId: ThreadId) =>
    [...entries.values()].filter((entry) => entry.input.threadId === threadId);

  const stopThread = Effect.fn("HubExecControl.stopThread")(function* (
    threadId: ThreadId,
    cause: ExecStopCause,
  ) {
    yield* Effect.forEach(execsOf(threadId), (entry) => stop(entry.input.execId, cause), {
      concurrency: "unbounded",
      discard: true,
    });
    if (THREAD_END_CAUSES.has(cause)) {
      yield* PubSub.publish(events, {
        _tag: "ThreadEnded",
        threadId,
        cause: cause as "stop" | "archive" | "delete" | "shutdown",
      });
    }
  });

  const launch = Effect.fn("HubExecControl.launch")(function* <A>(
    input: LaunchInput,
    exec: Effect.Effect<A, OniError, Scope.Scope>,
  ) {
    const entry: ExecEntry = { input, cause: undefined, ended: yield* Deferred.make<void>() };
    entries.set(input.execId, entry);
    const fiber = yield* FiberMap.run(
      fibers,
      input.execId,
      Effect.scoped(exec).pipe(
        Effect.onExit(() =>
          Effect.gen(function* () {
            entries.delete(input.execId);
            if (entry.cause === "interrupted" && input.journal !== undefined) {
              journals.set(input.threadId, input.journal());
            }
            yield* PubSub.publish(events, {
              _tag: "ExecEnded",
              threadId: input.threadId,
              execId: input.execId,
              cause: entry.cause ?? "completed",
            });
            yield* Deferred.succeed(entry.ended, undefined);
          }),
        ),
      ),
    );
    return Fiber.await(fiber).pipe(
      Effect.flatMap((exit) => {
        if (Exit.isSuccess(exit)) return Effect.succeed(exit.value);
        const stopped = entry.cause !== undefined || Exit.hasInterrupts(exit);
        return stopped && exit.cause.reasons.every((reason) => reason._tag === "Interrupt")
          ? Effect.fail(
              oniError("unavailable", "The script was stopped.", {
                reason: "stopped",
                tool: "run_code",
                data: { cause: entry.cause ?? "shutdown" },
              }),
            )
          : Effect.failCause(exit.cause);
      }),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const entry of entries.values()) entry.cause ??= "shutdown";
    }),
  );

  const hasActiveExec = (threadId: ThreadId) => Effect.sync(() => execsOf(threadId).length > 0);

  return HubExecControl.of({
    launch,
    stop,
    // Every 3.0 exec is foreground.
    stopForeground: stopThread,
    stopThread,
    hasForegroundExec: hasActiveExec,
    hasActiveExec,
    journal: Effect.fn("HubExecControl.journal")(function* (threadId: ThreadId) {
      const journal = journals.get(threadId);
      journals.delete(threadId);
      return journal;
    }),
    clearJournal: Effect.fn("HubExecControl.clearJournal")(function* (threadId: ThreadId) {
      journals.delete(threadId);
    }),
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(HubExecControl, make);
