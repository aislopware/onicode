import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { forkParked, withoutParentSpan } from "../serverActivation.ts";

export class Scheduler extends Context.Service<
  Scheduler,
  {
    readonly register: <E, R>(
      name: string,
      runDueWork: Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
    /** Runs one named source now instead of at the next tick. */
    readonly kick: (name: string) => Effect.Effect<void>;
  }
>()("onicode/scheduling/Scheduler") {}

const make = Effect.gen(function* () {
  const sources = yield* Ref.make(
    new Map<symbol, { readonly name: string; readonly run: Effect.Effect<void> }>(),
  );
  const register: Scheduler["Service"]["register"] = Effect.fnUntraced(function* <E, R>(
    name: string,
    runDueWork: Effect.Effect<void, E, R>,
  ) {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const permit = yield* Semaphore.make(1);
    const run = runDueWork.pipe(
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
    yield* forkParked(run);
  });
  const tick = Ref.get(sources).pipe(
    Effect.flatMap((current) =>
      Effect.forEach(current.values(), ({ run }) => run, { discard: true }),
    ),
  );
  const kick: Scheduler["Service"]["kick"] = (name) =>
    Ref.get(sources).pipe(
      Effect.flatMap((current) =>
        Effect.forEach(
          current.values(),
          (source) => (source.name === name ? source.run : Effect.void),
          { discard: true },
        ),
      ),
    );
  yield* forkParked(Effect.sleep("5 seconds").pipe(Effect.andThen(tick), Effect.forever));
  return Scheduler.of({ register, kick });
});

export const layer = Layer.effect(Scheduler, make);
