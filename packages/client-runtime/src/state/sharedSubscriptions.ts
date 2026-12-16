import * as Cause from "effect/Cause";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/**
 * One run of `lookup(key)` per key, however many read it: each reader gets the latest value,
 * then each new one, and fails as the run did. A healthy run stops `idleTimeToLive` after its
 * last reader leaves; a failed run invalidates its entry so the next reader retries fresh.
 */
export const make = Effect.fn("SharedSubscriptions.make")(function* <K, A, E, R>(options: {
  readonly lookup: (key: K) => Stream.Stream<A, E, R>;
  readonly idleTimeToLive: Duration.Input;
}) {
  const active = MutableHashMap.empty<
    K,
    SubscriptionRef.SubscriptionRef<Option.Option<Exit.Exit<A, E>>>
  >();
  const clearIfActive = (
    key: K,
    latest: SubscriptionRef.SubscriptionRef<Option.Option<Exit.Exit<A, E>>>,
  ): boolean => {
    if (Option.getOrUndefined(MutableHashMap.get(active, key)) !== latest) return false;
    MutableHashMap.remove(active, key);
    return true;
  };
  const invalidateIfActive = (
    key: K,
    latest: SubscriptionRef.SubscriptionRef<Option.Option<Exit.Exit<A, E>>>,
  ) =>
    Effect.suspend(() =>
      clearIfActive(key, latest) ? RcMap.invalidate(runs, key) : Effect.void,
    ).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true));

  const runs: RcMap.RcMap<
    K,
    SubscriptionRef.SubscriptionRef<Option.Option<Exit.Exit<A, E>>>
  > = yield* RcMap.make({
    lookup: Effect.fn("SharedSubscriptions.run")(function* (key: K) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const latest = yield* SubscriptionRef.make(Option.none<Exit.Exit<A, E>>());
          const stream = options.lookup(key);
          MutableHashMap.set(active, key, latest);
          yield* restore(
            stream.pipe(
              Stream.runForEach((value) =>
                SubscriptionRef.set(latest, Option.some(Exit.succeed(value))),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : Effect.uninterruptible(
                      invalidateIfActive(key, latest).pipe(
                        Effect.andThen(
                          SubscriptionRef.set(latest, Option.some(Exit.failCause(cause))),
                        ),
                      ),
                    ),
              ),
              Effect.provideService(Scheduler.PreventSchedulerYield, false),
            ),
          ).pipe(Effect.forkScoped);
          // Registered after the forked run so LIFO teardown clears ownership before interrupting
          // the run; a delayed failure during teardown then cannot evict a newer replacement run.
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              clearIfActive(key, latest);
            }),
          );
          return latest;
        }),
      );
    }),
    idleTimeToLive: options.idleTimeToLive,
  });

  // Untraced hot path: every subscriber enters acquire; spans belong on `SharedSubscriptions.run`.
  const acquire = Effect.fnUntraced(
    function* (key: K) {
      if (!(yield* RcMap.has(runs, key))) {
        MutableHashMap.remove(active, key);
      }
      return yield* RcMap.get(runs, key);
    },
    Effect.provideService(Scheduler.PreventSchedulerYield, true),
  );

  return (key: K) =>
    Stream.unwrap(Effect.map(acquire(key), SubscriptionRef.changes)).pipe(
      Stream.filterMap((latest) =>
        Option.match(latest, { onNone: () => Result.failVoid, onSome: Result.succeed }),
      ),
      Stream.mapEffect((exit) => exit),
    );
});
