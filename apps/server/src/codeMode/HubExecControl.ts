import {
  type ExecId,
  type ExecJournal,
  type ExecStatus,
  oniError,
  type OniError,
  type ProviderInstanceId,
  type RunCodeEnvelope,
  type RunCodeWaitingOn,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import { hasPendingBackgroundSubagent } from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type { McpCapability } from "../mcp/McpInvocationContext.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ExecCells } from "./CodeModeContext.ts";
import type { RecordedCall } from "./CodeModeStateStore.ts";

export type ExecStopCause =
  | "interrupted"
  | "steer_now"
  | "stop"
  | "archive"
  | "delete"
  | "rollback"
  | "shutdown"
  | "deadline"
  | "scheduled"
  | "exec_stop"
  | "code_mode_off";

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

const BACKGROUND_EXECS_PER_THREAD = 4;
const BACKGROUND_EXECS_PER_ENVIRONMENT = 32;
const ENDED_KEPT_PER_THREAD = 64;
/** Ended execs kept across the environment; the oldest is forgotten past this. */
const ENDED_KEPT = 1_024;

export interface LaunchInput {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly cells: ExecCells;
  /** What the exec called, kept when its result never reaches the model. */
  readonly journal?: (() => ExecJournal) | undefined;
  /** Calls charged so far, for status. */
  readonly callCount?: (() => number) | undefined;
  /** The calls made so far, for `oni.exec.calls` while the exec runs. */
  readonly calls?: (() => ReadonlyArray<RecordedCall>) | undefined;
  /** Set for a background exec a scheduled run launched; one live exec per task. */
  readonly scheduledTaskId?: string | undefined;
  /** Runs in the exec's fiber when a queued background exec is admitted. */
  readonly onAdmitted?: Effect.Effect<void> | undefined;
  /**
   * The thread's archive or delete, or the end of the run that launched the exec, read live inside
   * the admission a thread stop waits out.
   */
  readonly threadClosed: Effect.Effect<ThreadClosure | undefined, OniError>;
  /** Runs when the exec starts or stops waiting on the user, for its `exec:` item. */
  readonly onWaiting?: ((waiting: boolean) => Effect.Effect<void>) | undefined;
}

/** `stop`: the run that launched the exec is no longer the thread's active run, or was stopped. */
export type ThreadClosure = "archive" | "delete" | "stop";

/**
 * The thread's archive or delete from its projection, and with `runId`, `stop` once that run is no
 * longer live or a Stop reached it; a thread that is gone counts as deleted. A settled run stays
 * live while a background subagent of `providerInstanceId` works under it.
 */
export const threadClosedFrom = Effect.fn("HubExecControl.threadClosedFrom")(
  function* (
    projections: Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getThreadShell" | "hasRunInterruptRequest"
    >,
    threadId: ThreadId,
    runId?: RunId,
    providerInstanceId?: ProviderInstanceId,
  ) {
    const shell = yield* projections.getThreadShell(threadId);
    if (shell === null || shell.deletedAt !== null) return "delete" as const;
    if (shell.archivedAt !== null) return "archive" as const;
    if (runId === undefined) return undefined;
    const live =
      shell.activeRunId ??
      (shell.providerInstanceId === providerInstanceId &&
      hasPendingBackgroundSubagent(shell.pendingBackgroundTasks, providerInstanceId)
        ? shell.latestRunId
        : null);
    if (live !== runId) return "stop" as const;
    return (yield* projections.hasRunInterruptRequest(threadId, runId))
      ? ("stop" as const)
      : undefined;
  },
  Effect.mapError(() =>
    oniError("internal", "The script's thread could not be read; the script did not start.", {
      tool: "run_code",
    }),
  ),
);

export type ExecPhase = "queued" | "running";

interface ExecEntry {
  readonly input: LaunchInput;
  cause: ExecStopCause | undefined;
  phase: ExecPhase;
  /** Open questions to the user; the exec reads `waiting` while any is. */
  waiting: number;
  /** Counts toward the background slot caps. */
  liveBackground: boolean;
  detaching: boolean;
  readonly startedAt: number;
  readonly admitted: Deferred.Deferred<void>;
  readonly detachRequested: Deferred.Deferred<RunCodeWaitingOn | undefined>;
  readonly detached: Deferred.Deferred<void>;
  readonly ended: Deferred.Deferred<void>;
  /** Completes once the exec's outcome is known: its recorded result, or its stop. */
  readonly settled: Deferred.Deferred<void>;
}

interface EndedExec {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  /** Ran in the background, from launch or a detach: only then is its result kept. */
  readonly background: boolean;
  status: "completed" | "failed" | "cancelled";
  readonly callCount: number;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly settled: Deferred.Deferred<void>;
  result?: RunCodeEnvelope | undefined;
}

/** A foreground exec these end never answered its call; the next turn reads its journal. */
const JOURNALED_STOPS: ReadonlySet<ExecStopCause> = new Set(["interrupted", "stop", "steer_now"]);

const THREAD_END_CAUSES: ReadonlySet<ExecStopCause> = new Set([
  "stop",
  "archive",
  "delete",
  "shutdown",
]);

/** Why an exec ended. The VM runner's wall deadline fails the exec itself; nothing stops it. */
const endCause = (
  cause: ExecStopCause | undefined,
  exit: Exit.Exit<unknown, OniError>,
): ExecStopCause | "completed" => {
  if (cause !== undefined) return cause;
  if (Exit.isSuccess(exit)) return "completed";
  const error = Cause.findErrorOption(exit.cause);
  return Option.isSome(error) && error.value.reason === "exec_deadline" ? "deadline" : "completed";
};

/** A kept result without the returned value an exit-code failure also carries in its data. */
const slimResult = (result: RunCodeEnvelope): RunCodeEnvelope => {
  const { error } = result;
  const data = error?.data;
  if (error === undefined || typeof data !== "object" || data === null || !("value" in data)) {
    return result;
  }
  const rest = Object.fromEntries(Object.entries(data).filter(([key]) => key !== "value"));
  return {
    ...result,
    error: oniError(error.code, error.message, {
      ...(error.reason === undefined ? {} : { reason: error.reason }),
      ...(error.tool === undefined ? {} : { tool: error.tool }),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
      data: rest,
    }),
  };
};

const execNotFound = (execId: string) =>
  oniError("not_found", `No script ${execId} in this thread.`, {
    reason: "exec_not_found",
    data: { execId },
  });

export class HubExecControl extends Context.Service<
  HubExecControl,
  {
    /**
     * Forks the exec, owned by this service's scope, and returns its join. A background exec
     * (`cells.background`) waits for admission inside the fork: `phase` reads `queued` until then.
     */
    readonly launch: <A>(
      input: LaunchInput,
      exec: Effect.Effect<A, OniError, Scope.Scope>,
    ) => Effect.Effect<Effect.Effect<A, OniError>, OniError>;
    readonly phase: (execId: ExecId) => Effect.Effect<ExecPhase | undefined>;
    /** Returns once the exec has ended. */
    readonly stop: (execId: ExecId, cause: ExecStopCause) => Effect.Effect<void>;
    /** With `runId`, only the foreground execs that run launched. */
    readonly stopForeground: (
      threadId: ThreadId,
      cause: ExecStopCause,
      runId?: RunId,
    ) => Effect.Effect<void>;
    readonly stopThread: (threadId: ThreadId, cause: ExecStopCause) => Effect.Effect<void>;
    /** Stops the execs, foreground or background, that a run in `runIds` launched. */
    readonly stopRuns: (
      threadId: ThreadId,
      runIds: ReadonlySet<RunId>,
      cause: ExecStopCause,
    ) => Effect.Effect<void>;
    readonly stopScheduled: (taskId: string) => Effect.Effect<void>;
    /**
     * Moves a live foreground exec to the background in place. A launched-background or ended
     * exec returns at once; otherwise this resumes only after the detach completed.
     */
    readonly detach: (
      execId: ExecId,
      cause: "deadline" | "input_request",
      waitingOn?: RunCodeWaitingOn,
    ) => Effect.Effect<void, OniError>;
    /**
     * Completes when `detach` asked for this exec, with the call it waits on; never for one
     * launched in the background.
     */
    readonly detachRequested: (execId: ExecId) => Effect.Effect<RunCodeWaitingOn | undefined>;
    /** The run_code entry's side of a detach: the `exec:` item exists and its watcher runs. */
    readonly completeDetach: (execId: ExecId) => Effect.Effect<void>;
    /** The final envelope, for `oni.exec.status` and `oni.exec.wait`. */
    readonly recordResult: (execId: ExecId, result: RunCodeEnvelope) => Effect.Effect<void>;
    readonly status: (threadId: ThreadId, execId: ExecId) => Effect.Effect<ExecStatus, OniError>;
    /** A queued or running exec's calls so far; undefined once it ended or in another thread. */
    readonly liveCalls: (
      threadId: ThreadId,
      execId: ExecId,
    ) => Effect.Effect<ReadonlyArray<RecordedCall> | undefined>;
    /** The status once the exec has settled or `timeoutMs` passed, whichever is first. */
    readonly wait: (
      threadId: ThreadId,
      execId: ExecId,
      timeoutMs: number,
    ) => Effect.Effect<ExecStatus, OniError>;
    /**
     * A credential issued for the thread: its execs keep only the capabilities it carries, and
     * one without `code-mode` (a narrower credential) stops them.
     */
    readonly narrow: (
      threadId: ThreadId,
      capabilities: ReadonlySet<McpCapability>,
    ) => Effect.Effect<void>;
    readonly hasForegroundExec: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly hasActiveExec: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** The last exec's journal when its result never reached the model; cleared on read. */
    readonly journal: (threadId: ThreadId) => Effect.Effect<ExecJournal | undefined>;
    /** The last exec's journal, kept until `journalDelivered` says the model got it. */
    readonly pendingJournal: (threadId: ThreadId) => Effect.Effect<ExecJournal | undefined>;
    /** Clears the journal `pendingJournal` read; a newer one since stays. */
    readonly journalDelivered: (threadId: ThreadId) => Effect.Effect<void>;
    readonly clearJournal: (threadId: ThreadId) => Effect.Effect<void>;
    /** Runs `effect`, a question to the user, with the exec shown `waiting` meanwhile. */
    readonly waitingOnUser: <A, E, R>(
      execId: ExecId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly events: Stream.Stream<HubExecEvent>;
  }
>()("onicode/codeMode/HubExecControl") {}

const intersect = (
  current: ReadonlySet<McpCapability>,
  next: ReadonlySet<McpCapability>,
): ReadonlySet<McpCapability> => new Set([...current].filter((capability) => next.has(capability)));

const make = Effect.gen(function* () {
  const fibers = yield* FiberMap.make<ExecId>();
  const events = yield* PubSub.unbounded<HubExecEvent>();
  const entries = new Map<ExecId, ExecEntry>();
  const ended = new Map<ThreadId, Array<EndedExec>>();
  /** The same records by exec id, oldest first. */
  const endedById = new Map<ExecId, EndedExec>();
  const journals = new Map<ThreadId, ExecJournal>();
  const offeredJournals = new WeakSet<ExecJournal>();
  const queue: Array<ExecEntry> = [];
  // One launch admits at a time and a thread stop takes its list under the same permit, so a
  // launch either lands in the list or reads the archive or delete that stop followed.
  const admission = yield* Semaphore.make(1);

  const liveBackground = (threadId?: ThreadId) => {
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.liveBackground && (threadId === undefined || entry.input.threadId === threadId)) {
        count += 1;
      }
    }
    return count;
  };

  const slotsFull = (threadId: ThreadId) =>
    liveBackground() >= BACKGROUND_EXECS_PER_ENVIRONMENT ||
    liveBackground(threadId) >= BACKGROUND_EXECS_PER_THREAD;

  /** Admits queued background execs in launch order while the slot caps allow. */
  const admitQueued = () => {
    // A copy: admitting splices `queue`.
    for (const entry of queue.slice()) {
      if (liveBackground() >= BACKGROUND_EXECS_PER_ENVIRONMENT) return;
      if (liveBackground(entry.input.threadId) >= BACKGROUND_EXECS_PER_THREAD) continue;
      queue.splice(queue.indexOf(entry), 1);
      entry.liveBackground = true;
      entry.phase = "running";
      Deferred.doneUnsafe(entry.admitted, Exit.void);
    }
  };

  const release = (entry: ExecEntry) => {
    const queued = queue.indexOf(entry);
    if (queued !== -1) queue.splice(queued, 1);
    entry.liveBackground = false;
    admitQueued();
  };

  const forget = (record: EndedExec) => {
    endedById.delete(record.execId);
    const list = ended.get(record.threadId);
    const index = list?.indexOf(record) ?? -1;
    if (index !== -1) list!.splice(index, 1);
    if (list?.length === 0) ended.delete(record.threadId);
  };

  const remember = (record: EndedExec) => {
    const list = ended.get(record.threadId) ?? [];
    list.push(record);
    ended.set(record.threadId, list);
    endedById.set(record.execId, record);
    if (list.length > ENDED_KEPT_PER_THREAD) forget(list[0]!);
    if (endedById.size > ENDED_KEPT) forget(endedById.values().next().value!);
  };

  const endedOf = (threadId: ThreadId, execId: ExecId) => {
    const record = endedById.get(execId);
    return record?.threadId === threadId ? record : undefined;
  };

  const stop = Effect.fn("HubExecControl.stop")(function* (execId: ExecId, cause: ExecStopCause) {
    const entry = entries.get(execId);
    if (entry === undefined) return;
    entry.cause ??= cause;
    yield* FiberMap.remove(fibers, execId);
    yield* Deferred.await(entry.ended);
  });

  const execsOf = (threadId: ThreadId) =>
    [...entries.values()].filter((entry) => entry.input.threadId === threadId);

  /** A stop's targets, read under the admission permit so a launch mid-admission is among them. */
  const listed = (select: () => ReadonlyArray<ExecEntry>) =>
    admission.withPermits(1)(Effect.sync(select));

  const stopAll = (list: ReadonlyArray<ExecEntry>, cause: ExecStopCause) =>
    Effect.forEach(list, (entry) => stop(entry.input.execId, cause), {
      concurrency: "unbounded",
      discard: true,
    });

  const stopThread = Effect.fn("HubExecControl.stopThread")(function* (
    threadId: ThreadId,
    cause: ExecStopCause,
  ) {
    yield* stopAll(yield* listed(() => execsOf(threadId)), cause);
    // The thread left use: nothing reads its ended execs or journal again.
    if (cause === "archive" || cause === "delete") {
      for (const record of ended.get(threadId) ?? []) endedById.delete(record.execId);
      ended.delete(threadId);
      journals.delete(threadId);
    }
    if (THREAD_END_CAUSES.has(cause)) {
      yield* PubSub.publish(events, {
        _tag: "ThreadEnded",
        threadId,
        cause: cause as "stop" | "archive" | "delete" | "shutdown",
      });
    }
  });

  const admit = Effect.fn("HubExecControl.launch")(function* <A>(
    input: LaunchInput,
    exec: Effect.Effect<A, OniError, Scope.Scope>,
  ) {
    const closed = yield* input.threadClosed;
    if (closed !== undefined) {
      return yield* oniError(
        "unavailable",
        closed === "stop"
          ? "The thread has no running turn; the script did not start."
          : `The thread is ${closed === "archive" ? "archived" : "deleted"}; the script did not start.`,
        { reason: "stopped", tool: "run_code", data: { cause: closed } },
      );
    }
    const background = input.cells.background.value;
    if (background && input.scheduledTaskId !== undefined) {
      const running = [...entries.values()].find(
        (entry) =>
          entry.input.scheduledTaskId === input.scheduledTaskId &&
          entry.input.cells.background.value,
      );
      if (running !== undefined) {
        return yield* oniError(
          "conflict",
          "A background script from this scheduled task is still running.",
          {
            reason: "scheduled_exec_running",
            tool: "run_code",
            data: { execId: running.input.execId },
          },
        );
      }
    }
    const entry: ExecEntry = {
      input,
      cause: undefined,
      phase: background ? "queued" : "running",
      waiting: 0,
      liveBackground: false,
      detaching: false,
      startedAt: yield* Clock.currentTimeMillis,
      admitted: yield* Deferred.make<void>(),
      detachRequested: yield* Deferred.make<RunCodeWaitingOn | undefined>(),
      detached: yield* Deferred.make<void>(),
      ended: yield* Deferred.make<void>(),
      settled: yield* Deferred.make<void>(),
    };
    entries.set(input.execId, entry);
    if (background) {
      queue.push(entry);
      admitQueued();
    } else {
      Deferred.doneUnsafe(entry.admitted, Exit.void);
    }
    // The exec starts inside `FiberMap.run`; until the map holds its fiber, a stop its first
    // step wakes would find nothing to interrupt and wait on `ended` forever.
    const registered = yield* Deferred.make<void>();
    const fiber = yield* FiberMap.run(
      fibers,
      input.execId,
      Deferred.await(registered).pipe(
        Effect.andThen(
          entry.phase === "queued"
            ? Deferred.await(entry.admitted).pipe(Effect.andThen(input.onAdmitted ?? Effect.void))
            : Effect.void,
        ),
        Effect.andThen(Effect.scoped(exec)),
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            entries.delete(input.execId);
            release(entry);
            const endedAt = yield* Clock.currentTimeMillis;
            remember({
              execId: input.execId,
              threadId: input.threadId,
              background: input.cells.background.value,
              status:
                entry.cause !== undefined
                  ? "cancelled"
                  : Exit.isSuccess(exit)
                    ? "completed"
                    : "failed",
              callCount: input.callCount?.() ?? 0,
              startedAt: entry.startedAt,
              endedAt,
              settled: entry.settled,
            });
            if (
              entry.cause !== undefined &&
              JOURNALED_STOPS.has(entry.cause) &&
              !input.cells.background.value &&
              input.journal !== undefined
            ) {
              journals.set(input.threadId, input.journal());
            }
            yield* PubSub.publish(events, {
              _tag: "ExecEnded",
              threadId: input.threadId,
              execId: input.execId,
              cause: endCause(entry.cause, exit),
            });
            Deferred.doneUnsafe(entry.detached, Exit.void);
            if (entry.cause !== undefined) Deferred.doneUnsafe(entry.settled, Exit.void);
            yield* Deferred.succeed(entry.ended, undefined);
          }),
        ),
      ),
    );
    Deferred.doneUnsafe(registered, Exit.void);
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
  const launch = <A>(input: LaunchInput, exec: Effect.Effect<A, OniError, Scope.Scope>) =>
    admission.withPermits(1)(admit(input, exec));

  const detach = Effect.fn("HubExecControl.detach")(function* (
    execId: ExecId,
    cause: "deadline" | "input_request",
    waitingOn?: RunCodeWaitingOn,
  ) {
    const entry = entries.get(execId);
    if (entry === undefined) return;
    if (entry.detaching) return yield* Deferred.await(entry.detached);
    if (entry.input.cells.background.value) return;
    if (cause === "input_request" && slotsFull(entry.input.threadId)) {
      return yield* oniError(
        "unavailable",
        "Too many background scripts are running; this call cannot wait for an answer now.",
        { reason: "background_full", data: { execId } },
      );
    }
    // A deadline detach takes a slot even past the caps: the script is already running.
    entry.detaching = true;
    entry.input.cells.background.value = true;
    entry.liveBackground = true;
    Deferred.doneUnsafe(entry.detachRequested, Exit.succeed(waitingOn));
    yield* Deferred.await(entry.detached);
  });

  const statusOf = (threadId: ThreadId, execId: ExecId): ExecStatus | undefined => {
    const entry = entries.get(execId);
    if (entry !== undefined && entry.input.threadId === threadId) {
      return {
        execId,
        status: entry.waiting > 0 ? "waiting" : entry.phase,
        callCount: entry.input.callCount?.() ?? 0,
        startedAt: entry.startedAt,
      };
    }
    const record = endedOf(threadId, execId);
    if (record === undefined) return undefined;
    return {
      execId,
      status: record.status,
      callCount: record.callCount,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      ...(record.result === undefined ? {} : { result: record.result }),
    };
  };

  const status = Effect.fn("HubExecControl.status")(function* (threadId: ThreadId, execId: ExecId) {
    const found = statusOf(threadId, execId);
    if (found === undefined) return yield* execNotFound(execId);
    return found;
  });

  const wait = Effect.fn("HubExecControl.wait")(function* (
    threadId: ThreadId,
    execId: ExecId,
    timeoutMs: number,
  ) {
    const entry = entries.get(execId);
    const settled =
      entry !== undefined && entry.input.threadId === threadId
        ? entry.settled
        : endedOf(threadId, execId)?.settled;
    if (settled !== undefined) {
      yield* Deferred.await(settled).pipe(Effect.timeoutOption(timeoutMs));
    }
    return yield* status(threadId, execId);
  });

  const narrow = Effect.fn("HubExecControl.narrow")(function* (
    threadId: ThreadId,
    capabilities: ReadonlySet<McpCapability>,
  ) {
    yield* Effect.forEach(
      execsOf(threadId),
      (entry) => {
        const next = intersect(entry.input.cells.capabilities.value, capabilities);
        entry.input.cells.capabilities.value = next;
        return next.has("code-mode") ? Effect.void : stop(entry.input.execId, "code_mode_off");
      },
      { concurrency: "unbounded", discard: true },
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const entry of entries.values()) entry.cause ??= "shutdown";
    }),
  );

  const waitingOnUser = <A, E, R>(execId: ExecId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.suspend(() => {
        const entry = entries.get(execId);
        if (entry === undefined) return Effect.undefined;
        entry.waiting += 1;
        const shown = entry.waiting === 1 ? entry.input.onWaiting?.(true) : undefined;
        return (shown ?? Effect.void).pipe(Effect.as(entry));
      }),
      () => effect,
      (entry) =>
        Effect.suspend(() => {
          if (entry === undefined) return Effect.void;
          entry.waiting -= 1;
          // An exec that is ending gets its final state from its end, not "running".
          return entry.waiting === 0 && entry.cause === undefined && entries.has(execId)
            ? (entry.input.onWaiting?.(false) ?? Effect.void)
            : Effect.void;
        }),
    );

  const foregroundOf = (threadId: ThreadId) =>
    execsOf(threadId).filter((entry) => !entry.input.cells.background.value);

  return HubExecControl.of({
    launch,
    phase: Effect.fn("HubExecControl.phase")((execId) =>
      Effect.sync(() => entries.get(execId)?.phase),
    ),
    stop,
    stopForeground: Effect.fn("HubExecControl.stopForeground")(function* (threadId, cause, runId) {
      yield* stopAll(
        yield* listed(() =>
          foregroundOf(threadId).filter(
            (entry) => runId === undefined || entry.input.runId === runId,
          ),
        ),
        cause,
      );
    }),
    stopThread,
    stopRuns: Effect.fn("HubExecControl.stopRuns")(function* (threadId, runIds, cause) {
      yield* stopAll(
        yield* listed(() => execsOf(threadId).filter((entry) => runIds.has(entry.input.runId))),
        cause,
      );
    }),
    stopScheduled: Effect.fn("HubExecControl.stopScheduled")(function* (taskId) {
      yield* stopAll(
        yield* listed(() =>
          [...entries.values()].filter((entry) => entry.input.scheduledTaskId === taskId),
        ),
        "scheduled",
      );
    }),
    detach,
    detachRequested: Effect.fn("HubExecControl.detachRequested")(function* (execId) {
      const entry = entries.get(execId);
      if (entry === undefined) return yield* Effect.never;
      return yield* Deferred.await(entry.detachRequested);
    }),
    completeDetach: Effect.fn("HubExecControl.completeDetach")((execId) =>
      Effect.sync(() => {
        const entry = entries.get(execId);
        if (entry !== undefined) Deferred.doneUnsafe(entry.detached, Exit.void);
      }),
    ),
    recordResult: Effect.fn("HubExecControl.recordResult")((execId, result) =>
      Effect.sync(() => {
        const entry = entries.get(execId);
        const record = endedById.get(execId);
        if (record !== undefined && record.status !== "cancelled") {
          // A foreground result already reached the model in its reply.
          if (record.background) record.result = slimResult(result);
          record.status = result.ok ? "completed" : "failed";
        }
        const settled = entry?.settled ?? record?.settled;
        if (settled !== undefined) Deferred.doneUnsafe(settled, Exit.void);
      }),
    ),
    status,
    liveCalls: Effect.fn("HubExecControl.liveCalls")((threadId, execId) =>
      Effect.sync(() => {
        const entry = entries.get(execId);
        if (entry === undefined || entry.input.threadId !== threadId) return undefined;
        return entry.input.calls?.() ?? [];
      }),
    ),
    wait,
    narrow,
    hasForegroundExec: Effect.fn("HubExecControl.hasForegroundExec")((threadId) =>
      Effect.sync(() => foregroundOf(threadId).length > 0),
    ),
    hasActiveExec: Effect.fn("HubExecControl.hasActiveExec")((threadId) =>
      Effect.sync(() => execsOf(threadId).length > 0),
    ),
    journal: Effect.fn("HubExecControl.journal")((threadId: ThreadId) =>
      Effect.sync(() => {
        const journal = journals.get(threadId);
        journals.delete(threadId);
        return journal;
      }),
    ),
    pendingJournal: Effect.fn("HubExecControl.pendingJournal")((threadId: ThreadId) =>
      Effect.sync(() => {
        const journal = journals.get(threadId);
        if (journal !== undefined) offeredJournals.add(journal);
        return journal;
      }),
    ),
    journalDelivered: Effect.fn("HubExecControl.journalDelivered")((threadId: ThreadId) =>
      Effect.sync(() => {
        const journal = journals.get(threadId);
        if (journal !== undefined && offeredJournals.has(journal)) journals.delete(threadId);
      }),
    ),
    clearJournal: Effect.fn("HubExecControl.clearJournal")((threadId: ThreadId) =>
      Effect.sync(() => {
        journals.delete(threadId);
      }),
    ),
    waitingOnUser,
    events: Stream.fromPubSub(events),
  });
});

export const layer = Layer.effect(HubExecControl, make);
