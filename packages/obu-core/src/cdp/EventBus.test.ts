import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Lagged, makeEventBus } from "./EventBus.ts";

describe("EventBus", () => {
  it.effect("delivers every item to every subscriber in order", () =>
    Effect.gen(function* () {
      const bus = makeEventBus<number>(8);
      bus.publish(0);
      const first = yield* bus.subscribe;
      const second = yield* bus.subscribe;
      for (const item of [1, 2, 3]) bus.publish(item);
      assert.deepStrictEqual([yield* first.recv, yield* first.recv, yield* first.recv], [1, 2, 3]);
      assert.deepStrictEqual(
        [yield* second.recv, yield* second.recv, yield* second.recv],
        [1, 2, 3],
      );
      assert.strictEqual(first.poll(), undefined);
    }).pipe(Effect.scoped),
  );

  it.effect("drops the oldest items of a full subscriber and reports the gap once", () =>
    Effect.gen(function* () {
      const bus = makeEventBus<number>(4);
      const slow = yield* bus.subscribe;
      for (let item = 1; item <= 100_000; item += 1) bus.publish(item);
      assert.strictEqual(yield* slow.recv, Lagged);
      const rest = [yield* slow.recv, yield* slow.recv, yield* slow.recv, yield* slow.recv];
      assert.deepStrictEqual(rest, [99_997, 99_998, 99_999, 100_000]);
      assert.strictEqual(slow.poll(), undefined);
      assert.strictEqual(bus.lagCount(), 1);
    }).pipe(Effect.scoped),
  );

  it.effect("lets a subscriber drain what it holds after close, then ends it", () =>
    Effect.gen(function* () {
      const bus = makeEventBus<string>(8);
      const subscription = yield* bus.subscribe;
      bus.publish("last");
      bus.close();
      bus.publish("after close");
      assert.strictEqual(yield* subscription.recv, "last");
      const ended = yield* Effect.flip(subscription.recv);
      assert.strictEqual(ended._tag, "CdpClosed");
      const late = yield* bus.subscribe;
      assert.strictEqual((yield* Effect.flip(late.recv))._tag, "CdpClosed");
    }).pipe(Effect.scoped),
  );

  it.effect("forgets a subscriber when its scope closes", () =>
    Effect.gen(function* () {
      const bus = makeEventBus<number>(8);
      yield* Effect.scoped(bus.subscribe);
      assert.strictEqual(bus.subscriberCount(), 0);
    }),
  );
});
