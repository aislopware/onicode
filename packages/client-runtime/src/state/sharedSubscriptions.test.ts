import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as Stream from "effect/Stream";

import * as SharedSubscriptions from "./sharedSubscriptions.ts";

describe("SharedSubscriptions", () => {
  it.effect("runs once per key and gives a late reader the latest value", () =>
    Effect.gen(function* () {
      const runs: Array<string> = [];
      const values = yield* Queue.unbounded<number>();
      const sawFirst = yield* Deferred.make<void>();
      const follow = yield* SharedSubscriptions.make({
        lookup: (key: { readonly id: string }) => {
          runs.push(key.id);
          return Stream.fromQueue(values);
        },
        idleTimeToLive: "1 minute",
      });
      const first = yield* follow({ id: "a" }).pipe(
        Stream.tap((value) => (value === 1 ? Deferred.succeed(sawFirst, undefined) : Effect.void)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Queue.offer(values, 1);
      yield* Deferred.await(sawFirst);
      expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(1));
      yield* Queue.offer(values, 2);

      expect(yield* Fiber.join(first)).toEqual([1, 2]);
      expect(runs).toEqual(["a"]);
    }),
  );

  it.effect(
    "invalidates failed runs so the next reader retries instead of caching the failure",
    () =>
      Effect.gen(function* () {
        let attempt = 0;
        const follow = yield* SharedSubscriptions.make({
          lookup: (_key: { readonly id: string }) => {
            attempt += 1;
            return attempt === 1 ? Stream.fail("boom" as const) : Stream.make(42);
          },
          idleTimeToLive: "5 minutes",
        });

        expect(yield* Effect.flip(Stream.runHead(follow({ id: "a" })))).toBe("boom");

        expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(42));
        expect(attempt).toBe(2);
      }),
  );

  it.effect(
    "does not let a delayed failure from an evicted run invalidate a newer replacement run",
    () =>
      Effect.gen(function* () {
        const baseScheduler = yield* Scheduler.Scheduler;
        let checkedUninterruptibleTeardownSteps = 0;
        let exhaustedFailurePath = false;

        // Pause run 1 at every op yield along its failure path while reader 1 evicts it
        // (idleTimeToLive: 0) and reader 2 starts a healthy replacement run for the same key.
        for (let pauseAtStep = 1; pauseAtStep <= 40; pauseAtStep += 1) {
          let attempt = 0;
          let stepCount = 0;
          let tracking = false;
          let holdNext = false;
          let targetFiber: Fiber.Fiber<unknown, unknown> | undefined;
          let pausedTask: (() => void) | undefined;
          let pendingTasks = 0;
          const idleWaiters = new Set<() => void>();
          const baseDispatcher = baseScheduler.makeDispatcher();

          const notifyIfIdle = () => {
            if (pendingTasks > 0) return;
            const waiters = Array.from(idleWaiters);
            idleWaiters.clear();
            for (const waiter of waiters) {
              waiter();
            }
          };

          const awaitIdle = Effect.callback<void>((resume) => {
            // Schedule on the base dispatcher so the current fiber finishes yielding before we check idle.
            let done = false;
            const waiter = () => {
              if (done) return;
              done = true;
              resume(Effect.void);
            };
            idleWaiters.add(waiter);
            baseDispatcher.scheduleTask(() => {
              notifyIfIdle();
            }, 0);
            return Effect.sync(() => {
              done = true;
              idleWaiters.delete(waiter);
            });
          });

          const interceptingScheduler: Scheduler.Scheduler = {
            executionMode: baseScheduler.executionMode,
            makeDispatcher: () => ({
              scheduleTask(task, priority) {
                if (holdNext && pausedTask === undefined) {
                  holdNext = false;
                  pausedTask = task;
                  return;
                }
                pendingTasks += 1;
                baseDispatcher.scheduleTask(() => {
                  try {
                    task();
                  } finally {
                    pendingTasks -= 1;
                    notifyIfIdle();
                  }
                }, priority);
              },
              flush: () => baseDispatcher.flush(),
            }),
            shouldYield(fiber) {
              if (tracking && fiber === targetFiber && fiber.currentOpCount >= 1) {
                stepCount += 1;
                if (stepCount === pauseAtStep) {
                  holdNext = true;
                }
              }
              return fiber.currentOpCount >= 1;
            },
          };

          const hitPause = yield* Effect.scoped(
            Effect.gen(function* () {
              const triggerFail = yield* Deferred.make<void>();
              const releaseReader1 = yield* Deferred.make<void>();
              const sawFirst = yield* Deferred.make<void>();
              const sawSecond = yield* Deferred.make<void>();
              const follow = yield* SharedSubscriptions.make({
                lookup: (_key: { readonly id: string }) => {
                  attempt += 1;
                  if (attempt === 1) {
                    return Stream.make(1).pipe(
                      Stream.concat(
                        Stream.fromEffect(
                          Effect.gen(function* () {
                            targetFiber = Fiber.getCurrent();
                            yield* Deferred.await(triggerFail);
                            tracking = true;
                            return yield* Effect.fail("boom" as const);
                          }),
                        ),
                      ),
                    );
                  }
                  return Stream.make(attempt).pipe(Stream.concat(Stream.never));
                },
                idleTimeToLive: 0,
              });

              const reader1 = yield* follow({ id: "a" }).pipe(
                Stream.tap(() =>
                  Deferred.succeed(sawFirst, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseReader1)),
                  ),
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkChild,
              );
              yield* Deferred.await(sawFirst);

              yield* Deferred.succeed(triggerFail, undefined);
              yield* awaitIdle;
              if (pausedTask === undefined) {
                yield* Deferred.succeed(releaseReader1, undefined);
                yield* Fiber.await(reader1);
                return false;
              }

              // Evict run 1 from RcMap while run 1 is paused mid-failure.
              yield* Deferred.succeed(releaseReader1, undefined);
              yield* awaitIdle;

              // Start healthy replacement run 2 for the same structural key.
              const reader2 = yield* follow({ id: "a" }).pipe(
                Stream.tap((value) =>
                  value === 2 ? Deferred.succeed(sawSecond, undefined) : Effect.void,
                ),
                Stream.runDrain,
                Effect.exit,
                Effect.forkChild,
              );
              yield* awaitIdle;
              const replacementActive = yield* Deferred.isDone(sawSecond);
              // Reader 1 stays suspended in Scope.close only when targetFiber was paused inside
              // Effect.uninterruptible (i.e. inside catchCause before invalidateIfActive completed).
              const pausedInsideUninterruptible = reader1.pollUnsafe() === undefined;
              const attemptsBeforeResume = attempt;

              // Resume run 1's paused failure task and wait for teardown to settle.
              const taskToResume = pausedTask;
              pendingTasks += 1;
              baseDispatcher.scheduleTask(() => {
                try {
                  taskToResume();
                } finally {
                  pendingTasks -= 1;
                  notifyIfIdle();
                }
              }, 0);
              yield* Fiber.await(reader1);
              yield* awaitIdle;

              if (replacementActive) {
                if (pausedInsideUninterruptible) {
                  checkedUninterruptibleTeardownSteps += 1;
                }
                // Reader 3 must share run 2 instead of starting a duplicate run 3.
                expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(2));
                expect(attempt).toBe(attemptsBeforeResume);
              }
              yield* Fiber.interrupt(reader2);
              return true;
            }),
          ).pipe(
            Effect.provideService(Scheduler.Scheduler, interceptingScheduler),
            Effect.provideService(Scheduler.MaxOpsBeforeYield, 1),
          );

          if (!hitPause) {
            exhaustedFailurePath = true;
            break;
          }
        }
        expect(exhaustedFailurePath).toBe(true);
        expect(checkedUninterruptibleTeardownSteps).toBeGreaterThan(0);
      }),
  );

  it.effect("recovers cleanly when lookup throws synchronously without leaking ownership", () =>
    Effect.gen(function* () {
      let attempt = 0;
      const follow = yield* SharedSubscriptions.make({
        lookup: (_key: { readonly id: string }) => {
          attempt += 1;
          if (attempt === 1) {
            throw new Error("sync-lookup-throw");
          }
          return Stream.make(77);
        },
        idleTimeToLive: 0,
      });

      const firstExit = yield* Effect.exit(Stream.runHead(follow({ id: "a" })));
      expect(firstExit._tag).toBe("Failure");
      expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(77));
      expect(attempt).toBe(2);
    }),
  );

  it.effect(
    "keeps active failure invalidation and replacement isolation intact under aggressive cooperative yielding",
    () =>
      Effect.gen(function* () {
        let attempt = 0;
        const follow = yield* SharedSubscriptions.make({
          lookup: (_key: { readonly id: string }) => {
            attempt += 1;
            return attempt === 1 ? Stream.fail("boom" as const) : Stream.make(99);
          },
          idleTimeToLive: "1 second",
        });

        expect(yield* Effect.flip(Stream.runHead(follow({ id: "a" })))).toBe("boom");
        expect(yield* Stream.runHead(follow({ id: "a" }))).toEqual(Option.some(99));
        expect(attempt).toBe(2);
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
  );
});
