import type {
  CodeModeLiveProgress as CodeModeLiveProgressPayload,
  ExecId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

export const CODE_MODE_PROGRESS_THROTTLE_MS = 200;
/** Grace window before marking an exec idle between gate calls (prevents flicker in tight op loops). */
export const CODE_MODE_PROGRESS_IDLE_GRACE_MS = 400;
const SUBSCRIBER_BUFFER_SIZE = 32;

interface ActiveEntry {
  latest: CodeModeLiveProgressPayload;
  /** Whether an external prompt/approval (`setWaiting`) is currently awaiting user input. */
  userWaiting: boolean;
  /** Whether the latest reported gate operation itself is a waiting op. */
  opWaiting: boolean;
  lastEmittedAt: number;
  pending: CodeModeLiveProgressPayload | undefined;
  flushFiber: Fiber.Fiber<void, never> | undefined;
  flushGen: number;
  idleFiber: Fiber.Fiber<void, never> | undefined;
  idleGen: number;
}

export class CodeModeLiveProgress extends Context.Service<
  CodeModeLiveProgress,
  {
    /** Records an active gate call and notifies thread subscribers (throttled per exec). */
    readonly report: (
      threadId: ThreadId,
      progress: CodeModeLiveProgressPayload,
    ) => Effect.Effect<void>;
    /** Updates the waiting state of an active exec immediately, if one is tracked. */
    readonly setWaiting: (
      threadId: ThreadId,
      execId: ExecId,
      waiting: boolean,
    ) => Effect.Effect<void>;
    /** Retargets an active exec (e.g. on detach to `exec:<execId>`) and re-emits immediately. */
    readonly retarget: (
      threadId: ThreadId,
      execId: ExecId,
      toolUseId: string,
    ) => Effect.Effect<void>;
    /** Schedules an idle transition after `CODE_MODE_PROGRESS_IDLE_GRACE_MS` when no gate op is in flight. */
    readonly scheduleIdle: (threadId: ThreadId, execId: ExecId) => Effect.Effect<void>;
    /** Clears an active exec and emits a terminal `phase: "cleared"` notification immediately. */
    readonly clear: (threadId: ThreadId, execId: ExecId) => Effect.Effect<void>;
    /** Current active progress entries for a thread. */
    readonly snapshot: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<CodeModeLiveProgressPayload>>;
    /** Emits current active entries for `threadId` immediately, then streams live updates. */
    readonly stream: (threadId: ThreadId) => Stream.Stream<CodeModeLiveProgressPayload>;
    /** Synchronous check for whether a running `run_code` item is currently blocked in a wait op. */
    readonly isItemWaiting: (
      threadId: ThreadId,
      runId: RunId | null,
      toolUseId?: string | null,
    ) => boolean;
    /** Emits when a thread's aggregate waiting-exec state flips between `false` and `true`. */
    readonly waitingEdges: Stream.Stream<{
      readonly threadId: ThreadId;
      readonly waiting: boolean;
    }>;
  }
>()("onicode/codeMode/CodeModeLiveProgress") {}

const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const activeByThread = new Map<ThreadId, Map<ExecId, ActiveEntry>>();
  const listenersByThread = new Map<
    ThreadId,
    Set<(progress: CodeModeLiveProgressPayload) => void>
  >();
  const waitingStateByThread = new Map<ThreadId, "none" | "some" | "all">();
  const waitingEdgeListeners = new Set<
    (edge: { readonly threadId: ThreadId; readonly waiting: boolean }) => void
  >();

  const threadWaitingState = (threadId: ThreadId): "none" | "some" | "all" => {
    const threadMap = activeByThread.get(threadId);
    if (threadMap === undefined) return "none";
    let runningCount = 0;
    let waitingCount = 0;
    for (const entry of threadMap.values()) {
      if (entry.latest.phase !== "running") continue;
      runningCount += 1;
      if (entry.latest.waiting === true) waitingCount += 1;
    }
    if (waitingCount === 0) return "none";
    return waitingCount === runningCount ? "all" : "some";
  };

  const syncWaitingEdge = (threadId: ThreadId) => {
    const state = threadWaitingState(threadId);
    const previous = waitingStateByThread.get(threadId) ?? "none";
    if (state === previous) return;
    if (state === "none") waitingStateByThread.delete(threadId);
    else waitingStateByThread.set(threadId, state);
    const waiting = state === "all";
    for (const listener of waitingEdgeListeners) {
      listener({ threadId, waiting });
    }
  };

  const notify = (threadId: ThreadId, progress: CodeModeLiveProgressPayload) => {
    syncWaitingEdge(threadId);
    const listeners = listenersByThread.get(threadId);
    if (listeners === undefined || listeners.size === 0) return;
    for (const listener of listeners) {
      listener(progress);
    }
  };

  /** Non-blocking fiber cancel so state mutations and notifications never suspend mid-transition. */
  const cancelFiberAsync = (fiber: Fiber.Fiber<void, never> | undefined): Effect.Effect<void> =>
    fiber === undefined
      ? Effect.void
      : Fiber.interrupt(fiber).pipe(Effect.forkIn(serviceScope), Effect.asVoid);

  const detachFlush = (entry: ActiveEntry): Fiber.Fiber<void, never> | undefined => {
    entry.flushGen += 1;
    const fiber = entry.flushFiber;
    entry.flushFiber = undefined;
    return fiber;
  };

  const detachIdle = (entry: ActiveEntry): Fiber.Fiber<void, never> | undefined => {
    entry.idleGen += 1;
    const fiber = entry.idleFiber;
    entry.idleFiber = undefined;
    return fiber;
  };

  const withEffectiveWaiting = (
    payload: CodeModeLiveProgressPayload,
    waiting: boolean,
  ): CodeModeLiveProgressPayload =>
    waiting
      ? { ...payload, waiting: true }
      : {
          execId: payload.execId,
          runId: payload.runId,
          ...(payload.toolUseId === undefined ? {} : { toolUseId: payload.toolUseId }),
          ...(payload.codeHash === undefined ? {} : { codeHash: payload.codeHash }),
          seq: payload.seq,
          action: payload.action,
          phase: payload.phase,
        };

  const report = Effect.fnUntraced(function* (
    threadId: ThreadId,
    progress: CodeModeLiveProgressPayload,
  ) {
    const now = yield* Clock.currentTimeMillis;
    let threadMap = activeByThread.get(threadId);
    if (threadMap === undefined) {
      threadMap = new Map();
      activeByThread.set(threadId, threadMap);
    }
    const existing = threadMap.get(progress.execId);
    if (existing === undefined) {
      const opWaiting = progress.waiting === true;
      const entry: ActiveEntry = {
        latest: progress,
        userWaiting: false,
        opWaiting,
        lastEmittedAt: now,
        pending: undefined,
        flushFiber: undefined,
        flushGen: 0,
        idleFiber: undefined,
        idleGen: 0,
      };
      threadMap.set(progress.execId, entry);
      notify(threadId, progress);
      return;
    }

    const oldIdle = detachIdle(existing);
    existing.opWaiting = progress.waiting === true;
    const effectiveWaiting = existing.userWaiting || existing.opWaiting;
    const next = withEffectiveWaiting(progress, effectiveWaiting);
    const waitingChanged = (existing.latest.waiting === true) !== effectiveWaiting;
    const phaseChanged = existing.latest.phase !== next.phase;
    existing.latest = next;
    const elapsed = now - existing.lastEmittedAt;

    if (waitingChanged || phaseChanged || elapsed >= CODE_MODE_PROGRESS_THROTTLE_MS) {
      const oldFlush = detachFlush(existing);
      existing.pending = undefined;
      existing.lastEmittedAt = now;
      notify(threadId, next);
      yield* cancelFiberAsync(oldIdle);
      yield* cancelFiberAsync(oldFlush);
      return;
    }

    existing.pending = next;
    if (existing.flushFiber === undefined) {
      const delay = Math.max(1, CODE_MODE_PROGRESS_THROTTLE_MS - elapsed);
      const gen = existing.flushGen;
      existing.flushFiber = yield* Effect.sleep(Duration.millis(delay)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const flushedAt = yield* Clock.currentTimeMillis;
            if (existing.flushGen !== gen) return;
            existing.flushFiber = undefined;
            const flushed = existing.pending;
            existing.pending = undefined;
            if (flushed === undefined) return;
            if (activeByThread.get(threadId)?.get(progress.execId) !== existing) return;
            existing.lastEmittedAt = flushedAt;
            notify(threadId, flushed);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
    }
    yield* cancelFiberAsync(oldIdle);
  });

  const setWaiting = Effect.fnUntraced(function* (
    threadId: ThreadId,
    execId: ExecId,
    waiting: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const existing = activeByThread.get(threadId)?.get(execId);
    if (existing === undefined) return;
    existing.userWaiting = waiting;
    const effectiveWaiting = existing.userWaiting || existing.opWaiting;
    if ((existing.latest.waiting === true) === effectiveWaiting) return;
    const next = withEffectiveWaiting(
      effectiveWaiting ? { ...existing.latest, phase: "running" } : existing.latest,
      effectiveWaiting,
    );
    const oldFlush = detachFlush(existing);
    const oldIdle = effectiveWaiting ? detachIdle(existing) : undefined;
    existing.pending = undefined;
    existing.latest = next;
    existing.lastEmittedAt = now;
    notify(threadId, next);
    yield* cancelFiberAsync(oldFlush);
    yield* cancelFiberAsync(oldIdle);
  });

  const retarget = Effect.fnUntraced(function* (
    threadId: ThreadId,
    execId: ExecId,
    toolUseId: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const existing = activeByThread.get(threadId)?.get(execId);
    if (existing === undefined || existing.latest.toolUseId === toolUseId) return;
    const next: CodeModeLiveProgressPayload = { ...existing.latest, toolUseId };
    const oldFlush = detachFlush(existing);
    existing.pending = undefined;
    existing.latest = next;
    existing.lastEmittedAt = now;
    notify(threadId, next);
    yield* cancelFiberAsync(oldFlush);
  });

  const scheduleIdle = Effect.fnUntraced(function* (threadId: ThreadId, execId: ExecId) {
    const existing = activeByThread.get(threadId)?.get(execId);
    if (existing === undefined) return;
    // `scheduleIdle` is only called when no gate op is in flight, so any op-level wait has ended.
    existing.opWaiting = false;
    if (existing.latest.phase === "idle" || existing.userWaiting) {
      return;
    }
    const oldIdle = detachIdle(existing);
    const gen = existing.idleGen;
    existing.idleFiber = yield* Effect.sleep(
      Duration.millis(CODE_MODE_PROGRESS_IDLE_GRACE_MS),
    ).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const idleAt = yield* Clock.currentTimeMillis;
          if (existing.idleGen !== gen) return;
          existing.idleFiber = undefined;
          if (activeByThread.get(threadId)?.get(execId) !== existing) return;
          if (existing.latest.phase === "idle" || existing.userWaiting) return;
          const oldFlush = detachFlush(existing);
          existing.pending = undefined;
          const next: CodeModeLiveProgressPayload = {
            execId: existing.latest.execId,
            runId: existing.latest.runId,
            ...(existing.latest.toolUseId === undefined
              ? {}
              : { toolUseId: existing.latest.toolUseId }),
            ...(existing.latest.codeHash === undefined
              ? {}
              : { codeHash: existing.latest.codeHash }),
            seq: existing.latest.seq,
            action: existing.latest.action,
            phase: "idle",
          };
          existing.latest = next;
          existing.lastEmittedAt = idleAt;
          notify(threadId, next);
          yield* cancelFiberAsync(oldFlush);
        }),
      ),
      Effect.forkIn(serviceScope),
    );
    yield* cancelFiberAsync(oldIdle);
  });

  const clear = Effect.fnUntraced(function* (threadId: ThreadId, execId: ExecId) {
    const threadMap = activeByThread.get(threadId);
    if (threadMap === undefined) return;
    const existing = threadMap.get(execId);
    if (existing === undefined) return;
    const oldFlush = detachFlush(existing);
    const oldIdle = detachIdle(existing);
    threadMap.delete(execId);
    if (threadMap.size === 0) activeByThread.delete(threadId);
    notify(threadId, {
      ...existing.latest,
      phase: "cleared",
    });
    yield* cancelFiberAsync(oldFlush);
    yield* cancelFiberAsync(oldIdle);
  });

  const snapshot = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* Effect.sync(() => {
      const threadMap = activeByThread.get(threadId);
      if (threadMap === undefined) return [];
      return Array.from(threadMap.values(), (entry) => entry.latest);
    });
  });

  const stream = (threadId: ThreadId): Stream.Stream<CodeModeLiveProgressPayload> =>
    Stream.callback<CodeModeLiveProgressPayload>(
      (mailbox) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = (progress: CodeModeLiveProgressPayload) => {
              Queue.offerUnsafe(mailbox, progress);
            };
            let listeners = listenersByThread.get(threadId);
            if (listeners === undefined) {
              listeners = new Set();
              listenersByThread.set(threadId, listeners);
            }
            listeners.add(listener);
            const threadMap = activeByThread.get(threadId);
            if (threadMap !== undefined) {
              for (const entry of threadMap.values()) {
                Queue.offerUnsafe(mailbox, entry.latest);
              }
            }
            return listener;
          }),
          (listener) =>
            Effect.sync(() => {
              const listeners = listenersByThread.get(threadId);
              if (listeners === undefined) return;
              listeners.delete(listener);
              if (listeners.size === 0) listenersByThread.delete(threadId);
            }),
        ),
      { bufferSize: SUBSCRIBER_BUFFER_SIZE, strategy: "sliding" },
    );

  const isItemWaiting = (
    threadId: ThreadId,
    runId: RunId | null,
    toolUseId?: string | null,
  ): boolean => {
    const threadMap = activeByThread.get(threadId);
    if (threadMap === undefined) return false;
    for (const entry of threadMap.values()) {
      if (entry.latest.waiting !== true || entry.latest.phase !== "running") continue;
      if (runId !== null && entry.latest.runId !== runId) continue;
      if (
        toolUseId != null &&
        entry.latest.toolUseId !== undefined &&
        entry.latest.toolUseId !== toolUseId
      ) {
        continue;
      }
      return true;
    }
    return false;
  };

  const waitingEdges: Stream.Stream<{
    readonly threadId: ThreadId;
    readonly waiting: boolean;
  }> = Stream.callback(
    (mailbox) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (edge: { readonly threadId: ThreadId; readonly waiting: boolean }) => {
            Queue.offerUnsafe(mailbox, edge);
          };
          waitingEdgeListeners.add(listener);
          return listener;
        }),
        (listener) =>
          Effect.sync(() => {
            waitingEdgeListeners.delete(listener);
          }),
      ),
    { bufferSize: SUBSCRIBER_BUFFER_SIZE, strategy: "sliding" },
  );

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      activeByThread.clear();
      listenersByThread.clear();
      waitingStateByThread.clear();
      waitingEdgeListeners.clear();
    }),
  );

  return CodeModeLiveProgress.of({
    report,
    setWaiting,
    retarget,
    scheduleIdle,
    clear,
    snapshot,
    stream,
    isItemWaiting,
    waitingEdges,
  });
});

export const layer = Layer.effect(CodeModeLiveProgress, make);
