import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

import { CdpClosed } from "./errors.ts";

/** Slots per subscriber. A dropped `Target.attachedToTarget` leaves a paused target frozen. */
export const EVENT_BUS_CAPACITY = 16384;

/** Events were dropped before the next one: the subscriber fell a full queue behind. */
export const Lagged: unique symbol = Symbol.for("onicode/obu/cdp/Lagged");
export type Lagged = typeof Lagged;

export interface Subscription<A> {
  /** The next item, or `Lagged` once after a gap. Fails with `CdpClosed` once the bus is closed and drained. */
  readonly recv: Effect.Effect<A | Lagged, CdpClosed>;
  /** The next item already queued, without waiting; `undefined` when there is none. */
  readonly poll: () => A | Lagged | undefined;
}

export interface EventBus<A> {
  /** Never blocks: a full subscriber loses its oldest item and is marked lagged. */
  readonly publish: (item: A) => void;
  readonly subscriberCount: () => number;
  /** How many times a subscriber fell behind and lost events. */
  readonly lagCount: () => number;
  readonly subscribe: Effect.Effect<Subscription<A>, never, Scope.Scope>;
  /** Ends every subscription after what it already holds; later subscriptions end at once. */
  readonly close: () => void;
  readonly isClosed: () => boolean;
}

interface Subscriber<A> {
  readonly queue: Queue.Queue<A, Cause.Done>;
  lagged: boolean;
}

const toClosed = () => new CdpClosed();

export const makeEventBus = <A>(capacity: number = EVENT_BUS_CAPACITY): EventBus<A> => {
  const subscribers = new Set<Subscriber<A>>();
  let closed = false;
  let lags = 0;

  const subscriptionOf = (subscriber: Subscriber<A>): Subscription<A> => ({
    recv: Effect.suspend(() => {
      if (subscriber.lagged) {
        subscriber.lagged = false;
        return Effect.succeed<A | Lagged>(Lagged);
      }
      return Queue.take(subscriber.queue).pipe(Effect.mapError(toClosed));
    }),
    poll: () => {
      if (subscriber.lagged) {
        subscriber.lagged = false;
        return Lagged;
      }
      const taken = Queue.takeUnsafe(subscriber.queue);
      return taken !== undefined && Exit.isSuccess(taken) ? taken.value : undefined;
    },
  });

  return {
    publish: (item) => {
      if (closed) return;
      for (const subscriber of subscribers) {
        if (!subscriber.lagged && Queue.sizeUnsafe(subscriber.queue) >= capacity) {
          subscriber.lagged = true;
          lags += 1;
        }
        Queue.offerUnsafe(subscriber.queue, item);
      }
    },
    subscriberCount: () => subscribers.size,
    lagCount: () => lags,
    subscribe: Effect.acquireRelease(
      Effect.gen(function* () {
        const subscriber: Subscriber<A> = {
          queue: yield* Queue.sliding<A, Cause.Done>(capacity),
          lagged: false,
        };
        if (closed) Queue.endUnsafe(subscriber.queue);
        else subscribers.add(subscriber);
        return subscriber;
      }),
      (subscriber) =>
        Effect.sync(() => {
          subscribers.delete(subscriber);
          Queue.endUnsafe(subscriber.queue);
        }),
    ).pipe(Effect.map(subscriptionOf)),
    close: () => {
      if (closed) return;
      closed = true;
      for (const subscriber of subscribers) Queue.endUnsafe(subscriber.queue);
      subscribers.clear();
    },
    isClosed: () => closed,
  };
};
