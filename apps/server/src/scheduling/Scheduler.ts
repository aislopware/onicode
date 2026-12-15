import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { forkParked, withoutParentSpan } from "../serverActivation.ts";

export interface SchedulerRegisterOptions {
  /** Per-source gate awaited before this source's initial run and periodic ticks; never blocks other sources. */
  readonly waitBeforeFirstRun?: Effect.Effect<void>;
}

export class Scheduler extends Context.Service<
  Scheduler,
  {
    readonly register: <E, R>(
      name: string,
      runDueWork: Effect.Effect<void, E, R>,
      options?: SchedulerRegisterOptions,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
    /** Triggers an immediate run of one named source (or all sources), respecting per-source single-flight permits. */
    readonly kick: (name?: string) => Effect.Effect<void>;
  }
>()("onicode/scheduling/Scheduler") {}

const make = Effect.gen(function* () {
  const sources = yield* Ref.make(
    new Map<symbol, { readonly name: string; readonly run: Effect.Effect<void> }>(),
  );
  const register: Scheduler["Service"]["register"] = Effect.fnUntraced(function* <E, R>(
    name: string,
    runDueWork: Effect.Effect<void, E, R>,
    options?: SchedulerRegisterOptions,
  ) {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const permit = yield* Semaphore.make(1);
    const gate =
      options?.waitBeforeFirstRun === undefined ? undefined : yield* Deferred.make<void>();
    const runImmediate = runDueWork.pipe(
      withoutParentSpan,
      Effect.provideContext(context),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Scheduler source failed", { source: name, cause }),
      ),
      permit.withPermitsIfAvailable(1),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
    const run =
      gate === undefined
        ? runImmediate
        : Deferred.isDone(gate).pipe(Effect.flatMap((open) => (open ? runImmediate : Effect.void)));
    const id = Symbol(name);
    yield* Effect.acquireRelease(
      Ref.update(sources, (current) => new Map(current).set(id, { name, run })),
      () =>
        Ref.update(sources, (current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        }),
    );
    // Due work waits for startup recovery, which would cancel runs it started.
    if (gate !== undefined && options?.waitBeforeFirstRun !== undefined) {
      yield* forkParked(
        options.waitBeforeFirstRun.pipe(
          Effect.ignore,
          Effect.andThen(Deferred.succeed(gate, undefined)),
          Effect.andThen(runImmediate),
        ),
      );
    } else {
      yield* forkParked(runImmediate);
    }
  });
  const tick = Ref.get(sources).pipe(
    Effect.flatMap((current) =>
      Effect.forEach(current.values(), (entry) => entry.run, { discard: true }),
    ),
  );
  const kick: Scheduler["Service"]["kick"] = Effect.fnUntraced(function* (name) {
    const current = yield* Ref.get(sources);
    for (const entry of current.values()) {
      if (name === undefined || entry.name === name) {
        yield* entry.run;
      }
    }
  });
  yield* forkParked(Effect.sleep("5 seconds").pipe(Effect.andThen(tick), Effect.forever));
  return Scheduler.of({ register, kick });
});

export const layer = Layer.effect(Scheduler, make);
