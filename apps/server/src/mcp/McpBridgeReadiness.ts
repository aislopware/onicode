import type { ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

/**
 * Whether the agy process spawned as `generation` has listed Onicode's tools: agy reads plugin
 * servers after the session starts, so a prompt sent before then runs without them.
 */
export class McpBridgeReadiness extends Context.Service<
  McpBridgeReadiness,
  {
    /** Idempotent per thread and generation. */
    readonly markListed: (threadId: ThreadId, generation: string) => Effect.Effect<void>;
    /** False when `timeout` passes first. Another generation's listing never counts. */
    readonly awaitListed: (
      threadId: ThreadId,
      generation: string,
      timeout: Duration.Input,
    ) => Effect.Effect<boolean>;
    /** On thread delete, or for one generation when its runtime closes. */
    readonly forget: (threadId: ThreadId, generation?: string) => Effect.Effect<void>;
  }
>()("onicode/mcp/McpBridgeReadiness") {}

type Generations = ReadonlyMap<string, Deferred.Deferred<void>>;

const make = Effect.gen(function* () {
  const listings = yield* Ref.make<ReadonlyMap<ThreadId, Generations>>(new Map());
  const listing = (threadId: ThreadId, generation: string) =>
    Deferred.make<void>().pipe(
      Effect.flatMap((created) =>
        Ref.modify(listings, (current) => {
          const generations = current.get(threadId);
          const existing = generations?.get(generation);
          if (existing !== undefined) return [existing, current];
          const next = new Map(current);
          next.set(threadId, new Map(generations).set(generation, created));
          return [created, next];
        }),
      ),
    );
  const forget = Effect.fn("McpBridgeReadiness.forget")(function (
    threadId: ThreadId,
    generation?: string,
  ) {
    return Ref.update(listings, (current) => {
      const generations = current.get(threadId);
      if (generations === undefined) return current;
      const next = new Map(current);
      if (generation === undefined) {
        next.delete(threadId);
        return next;
      }
      const kept = new Map(generations);
      kept.delete(generation);
      if (kept.size === 0) next.delete(threadId);
      else next.set(threadId, kept);
      return next;
    });
  });
  return McpBridgeReadiness.of({
    markListed: Effect.fn("McpBridgeReadiness.markListed")(function* (threadId, generation) {
      yield* Deferred.succeed(yield* listing(threadId, generation), undefined);
    }),
    awaitListed: Effect.fn("McpBridgeReadiness.awaitListed")(
      function* (threadId, generation, timeout) {
        const listed = yield* listing(threadId, generation);
        return Option.isSome(yield* Deferred.await(listed).pipe(Effect.timeoutOption(timeout)));
      },
    ),
    forget,
  });
});

export const layer = Layer.effect(McpBridgeReadiness, make);
