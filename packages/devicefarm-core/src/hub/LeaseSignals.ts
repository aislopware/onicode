import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { LeaseStore } from "./LeaseStore.ts";

export type WhileActive<A> =
  | { readonly _tag: "Done"; readonly value: A }
  | { readonly _tag: "Ended"; readonly reason: string };

interface LeaseEntry {
  readonly ended: Deferred.Deferred<string>;
  readonly adbScope: Scope.Closeable;
  readonly adbFibers: FiberSet.FiberSet<void, unknown>;
}

/**
 * One end signal and ADB fiber set per active lease, created when the lease is inserted (or found
 * active at start) so any stream or ADB tunnel opened around lease end sees it close promptly.
 */
export class LeaseSignals extends Context.Service<
  LeaseSignals,
  {
    readonly open: (leaseId: string) => Effect.Effect<void>;
    readonly end: (leaseId: string, reason: string) => Effect.Effect<void>;
    readonly isActive: (leaseId: string) => Effect.Effect<boolean>;
    /** The end reason; immediate when the lease already ended. */
    readonly ended: (leaseId: string) => Effect.Effect<string>;
    /** Runs `effect` until the lease ends, interrupting it then. */
    readonly whileActive: <A, E, R>(
      leaseId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<WhileActive<A>, E, R>;
    /** Runs `listener` whenever a lease ends; unregistered automatically when the caller's scope closes. */
    readonly onEnd: (
      listener: (leaseId: string, reason: string) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Forks an ADB tunnel fiber owned by `leaseId`; returns `undefined` if the lease is not active. */
    readonly forkAdb: <E, R>(
      leaseId: string,
      effect: Effect.Effect<void, E, R>,
    ) => Effect.Effect<Fiber.Fiber<void, E> | undefined, never, R>;
  }
>()("@onicode/devicefarm-core/hub/LeaseSignals") {
  static readonly layer = Layer.effect(
    LeaseSignals,
    Effect.gen(function* () {
      const store = yield* LeaseStore;
      const entries = new Map<string, LeaseEntry>();
      const endListeners = new Set<(leaseId: string, reason: string) => Effect.Effect<void>>();

      const createEntry = Effect.fn("LeaseSignals.createEntry")(function* () {
        const adbScope = yield* Scope.make();
        const adbFibers = yield* FiberSet.make<void, unknown>().pipe(Scope.provide(adbScope));
        return { ended: Deferred.makeUnsafe<string>(), adbScope, adbFibers } satisfies LeaseEntry;
      });

      const open = Effect.fn("LeaseSignals.open")(function* (leaseId: string) {
        if (entries.has(leaseId)) return;
        const entry = yield* createEntry();
        if (entries.has(leaseId)) {
          yield* Scope.close(entry.adbScope, Exit.void);
          return;
        }
        entries.set(leaseId, entry);
      });

      const end = Effect.fn("LeaseSignals.end")(function* (leaseId: string, reason: string) {
        const entry = entries.get(leaseId);
        entries.delete(leaseId);
        if (entry !== undefined) {
          Deferred.doneUnsafe(entry.ended, Effect.succeed(reason));
          yield* Scope.close(entry.adbScope, Exit.void);
        }
        for (const listener of Array.from(endListeners)) {
          yield* Effect.ignore(listener(leaseId, reason));
        }
      });

      const onEnd = (listener: (leaseId: string, reason: string) => Effect.Effect<void>) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            endListeners.add(listener);
          }),
          () =>
            Effect.sync(() => {
              endListeners.delete(listener);
            }),
        );

      for (const lease of yield* store.active) {
        yield* open(lease.id);
      }

      yield* Effect.addFinalizer(() =>
        Effect.forEach([...entries.keys()], (leaseId) => end(leaseId, "hub-shutdown"), {
          discard: true,
        }),
      );

      const ended = (leaseId: string) =>
        Effect.suspend(() => {
          const entry = entries.get(leaseId);
          return entry === undefined ? Effect.succeed("ended") : Deferred.await(entry.ended);
        });

      const forkAdb = <E, R>(leaseId: string, effect: Effect.Effect<void, E, R>) =>
        Effect.suspend(() => {
          const entry = entries.get(leaseId);
          if (entry === undefined) return Effect.undefined;
          return FiberSet.run(entry.adbFibers, effect) as Effect.Effect<
            Fiber.Fiber<void, E> | undefined,
            never,
            R
          >;
        });

      return LeaseSignals.of({
        open,
        end,
        isActive: Effect.fn("LeaseSignals.isActive")((leaseId: string) =>
          Effect.sync(() => entries.has(leaseId)),
        ),
        ended,
        whileActive: Effect.fn("LeaseSignals.whileActive")(function* <A, E, R>(
          leaseId: string,
          effect: Effect.Effect<A, E, R>,
        ): Effect.fn.Return<WhileActive<A>, E, R> {
          return yield* Effect.raceFirst(
            Effect.map(effect, (value): WhileActive<A> => ({ _tag: "Done", value })),
            Effect.map(ended(leaseId), (reason): WhileActive<A> => ({ _tag: "Ended", reason })),
          );
        }),
        onEnd,
        forkAdb,
      });
    }),
  );
}
