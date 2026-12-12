import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

export interface QuiescenceTracker {
  /** Tracks a background effect that must complete before the system is idle. */
  readonly busy: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Tracks a suspended wait (e.g. awaiting an external event or timeout) that does not block settling. */
  readonly waiting: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Tracks a queued handoff between producer and consumer; call the returned function once handed off. */
  readonly enqueue: () => () => void;
}

const noopRelease = () => {};

const noopTracker: QuiescenceTracker = {
  busy: (effect) => effect,
  waiting: (effect) => effect,
  enqueue: () => noopRelease,
};

/**
 * Optional runtime hook for deterministic settling in tests.
 * Defaults to a zero-overhead no-op in production.
 */
export class Quiescence extends Context.Reference<QuiescenceTracker>("@onicode/shared/Quiescence", {
  defaultValue: () => noopTracker,
}) {}

export interface QuiescenceSnapshot {
  readonly busy: number;
  readonly waiting: number;
  readonly queued: number;
}

export interface QuiescenceController {
  readonly tracker: QuiescenceTracker;
  readonly snapshot: () => QuiescenceSnapshot;
  readonly isIdle: () => boolean;
  readonly awaitIdle: Effect.Effect<void>;
}

class CurrentBusyId extends Context.Reference<symbol | undefined>(
  "@onicode/shared/Quiescence/CurrentBusyId",
  { defaultValue: () => undefined },
) {}

/** Creates an active quiescence controller for Story/test runners. */
export const makeController = (): QuiescenceController => {
  const activeBusy = new Set<symbol>();
  const waitingDepth = new Map<symbol, number>();
  let queuedCount = 0;
  const waiters = new Set<Deferred.Deferred<void>>();

  const isIdle = () => queuedCount === 0 && activeBusy.size === waitingDepth.size;

  const notifyIfIdle = () => {
    if (!isIdle() || waiters.size === 0) return;
    for (const waiter of waiters) {
      Deferred.doneUnsafe(waiter, Exit.succeed(undefined));
    }
    waiters.clear();
  };

  const tracker: QuiescenceTracker = {
    busy: (effect) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const id = Symbol("quiescence-busy");
          activeBusy.add(id);
          return id;
        }),
        (id) => Effect.provideService(effect, CurrentBusyId, id),
        (id) =>
          Effect.sync(() => {
            activeBusy.delete(id);
            waitingDepth.delete(id);
            notifyIfIdle();
          }),
      ),
    waiting: (effect) =>
      Effect.flatMap(CurrentBusyId, (id) => {
        if (id === undefined || !activeBusy.has(id)) return effect;
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            if (!activeBusy.has(id)) return false;
            waitingDepth.set(id, (waitingDepth.get(id) ?? 0) + 1);
            notifyIfIdle();
            return true;
          }),
          () => effect,
          (tracked) =>
            Effect.sync(() => {
              if (!tracked) return;
              const next = (waitingDepth.get(id) ?? 0) - 1;
              if (next > 0) waitingDepth.set(id, next);
              else waitingDepth.delete(id);
            }),
        );
      }),
    enqueue: () => {
      queuedCount += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        queuedCount = Math.max(0, queuedCount - 1);
        notifyIfIdle();
      };
    },
  };

  const awaitIdle: Effect.Effect<void> = Effect.suspend(() => {
    if (isIdle()) return Effect.void;
    return Deferred.make<void>().pipe(
      Effect.flatMap((waiter) => {
        waiters.add(waiter);
        if (isIdle()) {
          waiters.delete(waiter);
          return Effect.void;
        }
        return Deferred.await(waiter).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              waiters.delete(waiter);
            }),
          ),
        );
      }),
    );
  });

  return {
    tracker,
    snapshot: () => ({ busy: activeBusy.size, waiting: waitingDepth.size, queued: queuedCount }),
    isIdle,
    awaitIdle,
  };
};
