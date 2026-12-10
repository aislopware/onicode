import type { HubEvent, HubSseEvent } from "@onicode/devicefarm-contracts/views";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

interface Numbered {
  readonly id: number;
  readonly event: HubEvent;
}

const CAPACITY = 256;

/**
 * Turns numbered events into SSE frames. Every emit is published, so a gap in the ids is exactly
 * what this subscriber missed: it becomes one `lagged` frame before the next event.
 */
export const toSse = (events: Stream.Stream<Numbered>): Stream.Stream<HubSseEvent> =>
  events.pipe(
    Stream.mapAccum(
      (): number | undefined => undefined,
      (last, { id, event }): readonly [number, ReadonlyArray<HubSseEvent>] => {
        const frame: HubSseEvent = { id: String(id), event: event.type, data: event };
        const skipped = last === undefined ? 0 : id - last - 1;
        return [id, skipped > 0 ? [{ event: "lagged", data: { skipped } }, frame] : [frame]];
      },
    ),
  );

export class EventBus extends Context.Service<
  EventBus,
  {
    readonly emit: (event: HubEvent) => Effect.Effect<void>;
    /** Live hub events as SSE frames, from the moment the stream starts. */
    readonly sse: Stream.Stream<HubSseEvent>;
    /** Completes once an audit row was added after the last call; one pending signal is kept. */
    readonly awaitAuditAdded: Effect.Effect<void>;
  }
>()("@onicode/devicefarm-core/hub/EventBus") {
  static readonly layer = Layer.effect(
    EventBus,
    Effect.gen(function* () {
      const pubsub = yield* PubSub.sliding<Numbered>(CAPACITY);
      const auditAdded = yield* Queue.sliding<void>(1);
      const lock = yield* Semaphore.make(1);
      let nextId = 1;

      const emit = (event: HubEvent) =>
        lock
          .withPermit(
            Effect.suspend(() => {
              const id = nextId++;
              return PubSub.publish(pubsub, { id, event });
            }),
          )
          .pipe(
            Effect.andThen(
              event.type === "audit_added" ? Queue.offer(auditAdded, undefined) : Effect.void,
            ),
            Effect.asVoid,
          );

      return EventBus.of({
        emit,
        sse: toSse(Stream.fromPubSub(pubsub)),
        awaitAuditAdded: Queue.take(auditAdded),
      });
    }),
  );
}
