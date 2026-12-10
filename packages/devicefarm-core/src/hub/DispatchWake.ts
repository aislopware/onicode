import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

/**
 * Wakes the single dispatcher fiber. Anything that may free a device (lease end, inventory,
 * undrain, enable) only signals here, so no caller can be cancelled half-way through dispatch.
 */
export class DispatchWake extends Context.Service<
  DispatchWake,
  {
    readonly wake: Effect.Effect<void>;
    readonly take: Effect.Effect<void>;
  }
>()("@onicode/devicefarm-core/hub/DispatchWake") {
  static readonly layer = Layer.effect(
    DispatchWake,
    Effect.map(Queue.sliding<void>(1), (queue) =>
      DispatchWake.of({
        wake: Effect.asVoid(Queue.offer(queue, undefined)),
        take: Queue.take(queue),
      }),
    ),
  );
}
