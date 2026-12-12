import type {
  CodeModeLiveProgress as CodeModeLiveProgressPayload,
  ExecId,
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
const SUBSCRIBER_BUFFER_SIZE = 32;

interface ActiveEntry {
  latest: CodeModeLiveProgressPayload;
  lastEmittedAt: number;
  pending: CodeModeLiveProgressPayload | undefined;
  flushFiber: Fiber.Fiber<void, never> | undefined;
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
    /** Clears an active exec and emits a terminal `phase: "cleared"` notification immediately. */
    readonly clear: (threadId: ThreadId, execId: ExecId) => Effect.Effect<void>;
    /** Current active progress entries for a thread. */
    readonly snapshot: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<CodeModeLiveProgressPayload>>;
    /** Emits current active entries for `threadId` immediately, then streams live updates. */
    readonly stream: (threadId: ThreadId) => Stream.Stream<CodeModeLiveProgressPayload>;
  }
>()("onicode/codeMode/CodeModeLiveProgress") {}

const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const activeByThread = new Map<ThreadId, Map<ExecId, ActiveEntry>>();
  const listenersByThread = new Map<
    ThreadId,
    Set<(progress: CodeModeLiveProgressPayload) => void>
  >();

  const notify = (threadId: ThreadId, progress: CodeModeLiveProgressPayload) => {
    const listeners = listenersByThread.get(threadId);
    if (listeners === undefined || listeners.size === 0) return;
    for (const listener of listeners) {
      listener(progress);
    }
  };

  const cancelFlush = (entry: ActiveEntry): Effect.Effect<void> => {
    const fiber = entry.flushFiber;
    if (fiber === undefined) return Effect.void;
    entry.flushFiber = undefined;
    return Fiber.interrupt(fiber);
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
      const entry: ActiveEntry = {
        latest: progress,
        lastEmittedAt: now,
        pending: undefined,
        flushFiber: undefined,
      };
      threadMap.set(progress.execId, entry);
      notify(threadId, progress);
      return;
    }
    const waitingChanged = (existing.latest.waiting === true) !== (progress.waiting === true);
    existing.latest = progress;
    const elapsed = now - existing.lastEmittedAt;
    if (waitingChanged || elapsed >= CODE_MODE_PROGRESS_THROTTLE_MS) {
      yield* cancelFlush(existing);
      existing.pending = undefined;
      existing.lastEmittedAt = now;
      notify(threadId, progress);
      return;
    }
    existing.pending = progress;
    if (existing.flushFiber === undefined) {
      const delay = Math.max(1, CODE_MODE_PROGRESS_THROTTLE_MS - elapsed);
      existing.flushFiber = yield* Effect.sleep(Duration.millis(delay)).pipe(
        Effect.andThen(
          Effect.gen(function* () {
            existing.flushFiber = undefined;
            const flushed = existing.pending;
            existing.pending = undefined;
            if (flushed === undefined) return;
            if (activeByThread.get(threadId)?.get(progress.execId) !== existing) return;
            existing.lastEmittedAt = yield* Clock.currentTimeMillis;
            notify(threadId, flushed);
          }),
        ),
        Effect.forkIn(serviceScope),
      );
    }
  });

  const setWaiting = Effect.fnUntraced(function* (
    threadId: ThreadId,
    execId: ExecId,
    waiting: boolean,
  ) {
    const existing = activeByThread.get(threadId)?.get(execId);
    if (existing === undefined) return;
    if ((existing.latest.waiting === true) === waiting) return;
    const now = yield* Clock.currentTimeMillis;
    const next: CodeModeLiveProgressPayload = waiting
      ? { ...existing.latest, waiting: true }
      : {
          execId: existing.latest.execId,
          runId: existing.latest.runId,
          ...(existing.latest.toolUseId === undefined
            ? {}
            : { toolUseId: existing.latest.toolUseId }),
          seq: existing.latest.seq,
          action: existing.latest.action,
          phase: existing.latest.phase,
        };
    yield* cancelFlush(existing);
    existing.pending = undefined;
    existing.latest = next;
    existing.lastEmittedAt = now;
    notify(threadId, next);
  });

  const clear = Effect.fnUntraced(function* (threadId: ThreadId, execId: ExecId) {
    const threadMap = activeByThread.get(threadId);
    if (threadMap === undefined) return;
    const existing = threadMap.get(execId);
    if (existing === undefined) return;
    yield* cancelFlush(existing);
    threadMap.delete(execId);
    if (threadMap.size === 0) activeByThread.delete(threadId);
    notify(threadId, {
      ...existing.latest,
      phase: "cleared",
    });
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

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      activeByThread.clear();
      listenersByThread.clear();
    }),
  );

  return CodeModeLiveProgress.of({ report, setWaiting, clear, snapshot, stream });
});

export const layer = Layer.effect(CodeModeLiveProgress, make);
