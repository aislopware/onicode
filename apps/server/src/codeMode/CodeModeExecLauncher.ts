import { OniError, type RunCodeEnvelope } from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as CodeExecRecorder from "./CodeExecRecorder.ts";
import type { ExecCells, ExecContext } from "./CodeModeContext.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeLiveProgress from "./CodeModeLiveProgress.ts";
import * as CodeModeRunner from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import * as HubExecControl from "./HubExecControl.ts";

/** A foreground exec still running this long before its deadline detaches instead of failing. */
export const DETACH_BEFORE_DEADLINE_MS = 30_000;

const isOniError = Schema.is(OniError);

export interface LaunchExecInput<A, R> {
  readonly ctx: ExecContext;
  /** The same cells `ctx`'s readers close over. */
  readonly cells: ExecCells;
  readonly code: string;
  readonly title?: string | undefined;
  /** When the `run_code` request arrived; a background exec ends 6 h after it. */
  readonly arrivedAt: number;
  /** A foreground exec's wall deadline: the watchdog detaches it 30 s before. */
  readonly foregroundDeadline: number;
  /** When the watchdog detaches a foreground exec sooner than its deadline allows. */
  readonly detachAt?: number | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly threadClosed: HubExecControl.LaunchInput["threadClosed"];
  /** The VM run, admission included; the worker lives in its scope. */
  readonly exec: Effect.Effect<A, OniError, Scope.Scope>;
  /** The §5 reply for the exec's exit: a foreground call answers with it, a background end records its envelope. */
  readonly reply: (exit: Exit.Exit<A, OniError>) => Effect.Effect<R>;
  readonly envelopeOf: (reply: R) => RunCodeEnvelope;
  /** Runs instead of `reply` when the exec ends with no reply to build: drops what it held. */
  readonly discard?: Effect.Effect<void> | undefined;
}

export type LaunchOutcome<R> =
  | { readonly _tag: "Replied"; readonly reply: R }
  /** A background launch (`running` or `queued`) or a detach. */
  | { readonly _tag: "Answered"; readonly envelope: RunCodeEnvelope };

const answered = <R>(envelope: RunCodeEnvelope): LaunchOutcome<R> => ({
  _tag: "Answered",
  envelope,
});

/** Why a stopped exec's join failed, from its `unavailable { stopped }`. */
const stopCauseOf = (exit: Exit.Exit<unknown, OniError>) => {
  if (Exit.isSuccess(exit)) return undefined;
  const error = Cause.findErrorOption(exit.cause);
  if (error._tag === "None" || !isOniError(error.value) || error.value.reason !== "stopped") {
    return undefined;
  }
  const data = error.value.data as { readonly cause?: unknown } | undefined;
  return typeof data?.cause === "string" ? data.cause : "shutdown";
};

/** The Orchestrator already ended the item (stop), the rows are gone (delete), or recovery will (shutdown). */
const UNRECORDED_STOPS: ReadonlySet<string> = new Set(["stop", "delete", "shutdown"]);

/** What the watcher records for a background exec's exit (§1.4 step 5). */
export const watcherOutcome = (
  exit: Exit.Exit<unknown, OniError>,
): "nothing" | "cancelled" | "result" => {
  const stopCause = stopCauseOf(exit);
  if (stopCause === undefined) return "result";
  return UNRECORDED_STOPS.has(stopCause) ? "nothing" : "cancelled";
};

export class CodeModeExecLauncher extends Context.Service<
  CodeModeExecLauncher,
  {
    /**
     * Launches an exec through `HubExecControl` and answers the `run_code` call: the reply of a
     * foreground exec, the detached envelope of one that ran into its deadline, or `running` /
     * `queued` at once for a background exec, whose watcher records its end and wake.
     */
    readonly run: <A, R>(input: LaunchExecInput<A, R>) => Effect.Effect<LaunchOutcome<R>, OniError>;
    /** Resolves once no watcher is still recording a background exec's end; tests drain with it. */
    readonly idle: Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeExecLauncher") {}

const make = Effect.gen(function* () {
  const hub = yield* HubExecControl.HubExecControl;
  const recorder = yield* CodeExecRecorder.CodeExecRecorder;
  const runner = yield* CodeModeRunner.CodeModeRunner;
  const interpreter = yield* CodeModeInterpreter.CodeModeInterpreter;
  const spills = yield* CodeModeSpills.CodeModeSpills;
  const liveProgress = yield* Effect.serviceOption(CodeModeLiveProgress.CodeModeLiveProgress);
  const watchers = yield* FiberSet.make<void>();

  /** Follows a background exec to its end, refreshing its item, then records the end and wake. */
  const watch = <A, R>(
    input: LaunchExecInput<A, R>,
    join: Effect.Effect<A, OniError>,
  ): Effect.Effect<void> => {
    const { ctx } = input;
    const refresh = Effect.suspend(() =>
      recorder.progress(ctx.execId, { callCount: interpreter.callCount(ctx) }),
    ).pipe(Effect.repeat(Schedule.spaced(CodeExecRecorder.PROGRESS_REFRESH_MS)), Effect.asVoid);
    return Effect.gen(function* () {
      const exit = yield* join.pipe(
        Effect.raceFirst(Effect.andThen(refresh, Effect.never)),
        Effect.exit,
      );
      const outcome = watcherOutcome(exit);
      const callCount = interpreter.callCount(ctx);
      if (outcome !== "result") yield* input.discard ?? Effect.void;
      if (outcome === "nothing") return yield* recorder.forget(ctx.execId);
      if (outcome === "cancelled") {
        yield* recorder.ended(ctx.execId, {
          status: "cancelled",
          callCount,
          saveText: (text) =>
            spills.writeText({ threadId: ctx.threadId, execId: ctx.execId }, text),
        });
        return;
      }
      const envelope = input.envelopeOf(yield* input.reply(exit));
      yield* hub.recordResult(ctx.execId, envelope);
      yield* recorder.ended(ctx.execId, {
        status: envelope.ok ? "completed" : "failed",
        envelope,
        callCount,
        saveText: (text) => spills.writeText({ threadId: ctx.threadId, execId: ctx.execId }, text),
      });
    });
  };

  const forkWatcher = <A, R>(input: LaunchExecInput<A, R>, join: Effect.Effect<A, OniError>) =>
    watch(input, join).pipe(FiberSet.run(watchers), Effect.asVoid);

  const launchInput = <A, R>(input: LaunchExecInput<A, R>): HubExecControl.LaunchInput => ({
    execId: input.ctx.execId,
    threadId: input.ctx.threadId,
    runId: input.ctx.runId,
    cells: input.cells,
    journal: () => interpreter.journal(input.ctx),
    callCount: () => interpreter.callCount(input.ctx),
    calls: () => interpreter.calls(input.ctx),
    scheduledTaskId: input.scheduledTaskId,
    threadClosed: input.threadClosed,
    onAdmitted: admittedProgress(input.ctx),
    onWaiting: (waiting) =>
      Effect.suspend(() =>
        Effect.all(
          [
            recorder.progress(input.ctx.execId, {
              status: waiting ? "waiting" : "running",
              callCount: interpreter.callCount(input.ctx),
            }),
            Option.isSome(liveProgress)
              ? liveProgress.value.setWaiting(input.ctx.threadId, input.ctx.execId, waiting)
              : Effect.void,
          ],
          { discard: true },
        ),
      ),
  });

  const admittedProgress = (ctx: ExecContext) =>
    Effect.suspend(() =>
      recorder.progress(ctx.execId, { status: "running", callCount: interpreter.callCount(ctx) }),
    );

  /**
   * Gives a launched exec its item and watcher, or stops it and drops what it held when the item
   * cannot be written: an exec without either is one Stop cannot reach. Runs uninterruptibly.
   */
  const adopt = Effect.fnUntraced(function* <A, R>(
    input: LaunchExecInput<A, R>,
    join: Effect.Effect<A, OniError>,
    queued: boolean,
  ) {
    const { ctx } = input;
    yield* recorder
      .started({
        threadId: ctx.threadId,
        runId: ctx.runId,
        execId: ctx.execId,
        code: input.code,
        ...(input.title === undefined ? {} : { title: input.title }),
        queued,
      })
      .pipe(
        Effect.tapError(() =>
          hub.stop(ctx.execId, "interrupted").pipe(Effect.andThen(input.discard ?? Effect.void)),
        ),
      );
    // An admission or a question between the launch and the item found nothing to update.
    const live = yield* hub.status(ctx.threadId, ctx.execId).pipe(
      Effect.map((found) => found.status),
      Effect.orElseSucceed(() => undefined),
    );
    if (live === "waiting" || (queued && live === "running")) {
      yield* recorder.progress(ctx.execId, { status: live, callCount: interpreter.callCount(ctx) });
    }
    yield* forkWatcher(input, join);
  });

  const runBackground = Effect.fnUntraced(function* <A, R>(input: LaunchExecInput<A, R>) {
    const queued = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const join = yield* hub.launch(launchInput(input), input.exec);
        const queued = (yield* hub.phase(input.ctx.execId)) === "queued";
        yield* adopt(input, join, queued);
        return queued;
      }),
    );
    return answered<R>({
      ok: true,
      execId: input.ctx.execId,
      status: queued ? "queued" : "running",
    });
  });

  const runForeground = Effect.fnUntraced(function* <A, R>(input: LaunchExecInput<A, R>) {
    const { ctx } = input;
    const watchdog = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const at = Math.min(
        input.detachAt ?? Number.POSITIVE_INFINITY,
        input.foregroundDeadline - DETACH_BEFORE_DEADLINE_MS,
      );
      if (at > now) yield* Effect.sleep(at - now);
      yield* hub.detach(ctx.execId, "deadline");
      return yield* Effect.never;
    });
    const detachRequested = hub
      .detachRequested(ctx.execId)
      .pipe(Effect.map((waitingOn) => ({ _tag: "Detached", waitingOn }) as const));
    const first = yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const join = yield* hub.launch(launchInput(input), input.exec);
        const joined = join.pipe(
          Effect.exit,
          Effect.map((exit) => ({ _tag: "Joined", exit }) as const),
        );
        // Once detached the exec belongs to no request: its item and watcher must exist either way.
        const finishDetach = runner
          .extendDeadline(ctx.execId, input.arrivedAt + CodeModeRunner.BACKGROUND_WALL_MS)
          .pipe(
            Effect.andThen(adopt(input, join, false)),
            Effect.andThen(
              Option.isSome(liveProgress)
                ? liveProgress.value.retarget(ctx.threadId, ctx.execId, `exec:${ctx.execId}`)
                : Effect.void,
            ),
            Effect.ensuring(hub.completeDetach(ctx.execId)),
          );
        const raced = yield* restore(Effect.raceAll([joined, detachRequested, watchdog])).pipe(
          Effect.exit,
        );
        if (Exit.isSuccess(raced)) {
          if (raced.value._tag === "Detached") yield* finishDetach;
          return raced.value;
        }
        // A request that closes interrupts this fiber: a foreground exec stops with it, one a
        // detach already moved to the background keeps running as one.
        yield* ctx.isBackground()
          ? Effect.ignore(finishDetach)
          : hub.stop(ctx.execId, "interrupted").pipe(Effect.andThen(input.discard ?? Effect.void));
        return yield* Effect.failCause(raced.cause);
      }),
    );
    if (first._tag === "Joined") {
      // The exec has ended: its result is recorded, and what it held let go, even if the request
      // closes meanwhile, or `oni.exec.wait` would wait on it in vain.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const reply = yield* input.reply(first.exit);
          yield* hub.recordResult(ctx.execId, input.envelopeOf(reply));
          return { _tag: "Replied", reply } satisfies LaunchOutcome<R>;
        }),
      );
    }
    return answered<R>({
      ok: true,
      execId: ctx.execId,
      detached: true,
      ...(first.waitingOn === undefined ? {} : { waitingOn: first.waitingOn }),
      journal: interpreter.journal(ctx),
    });
  });

  const run = Effect.fn("CodeModeExecLauncher.run")(function* <A, R>(input: LaunchExecInput<A, R>) {
    return yield* input.cells.background.value ? runBackground(input) : runForeground(input);
  });

  return CodeModeExecLauncher.of({ run, idle: FiberSet.awaitEmpty(watchers) });
});

export const layer = Layer.effect(CodeModeExecLauncher, make);
