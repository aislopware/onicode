import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as McpBridgeReadiness from "./McpBridgeReadiness.ts";

const threadId = ThreadId.make("thread-bridge-readiness");

describe("McpBridgeReadiness", () => {
  it.effect("a listing answers the waiter of its generation, before or after it waits", () =>
    Effect.gen(function* () {
      const readiness = yield* McpBridgeReadiness.McpBridgeReadiness;
      const waiting = yield* readiness
        .awaitListed(threadId, "generation-1", "20 seconds")
        .pipe(Effect.forkChild);
      yield* readiness.markListed(threadId, "generation-1");
      yield* readiness.markListed(threadId, "generation-1");
      expect(yield* Fiber.join(waiting)).toBe(true);

      // agy may list before the first prompt waits.
      yield* readiness.markListed(threadId, "generation-2");
      expect(yield* readiness.awaitListed(threadId, "generation-2", "20 seconds")).toBe(true);
    }).pipe(Effect.provide(McpBridgeReadiness.layer)),
  );

  it.effect("ignores a listing from another generation and gives up after the timeout", () =>
    Effect.gen(function* () {
      const readiness = yield* McpBridgeReadiness.McpBridgeReadiness;
      const waiting = yield* readiness
        .awaitListed(threadId, "generation-2", "20 seconds")
        .pipe(Effect.forkChild);
      // The replaced process lists late.
      yield* readiness.markListed(threadId, "generation-1");
      yield* TestClock.adjust("19 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(waiting)).toBe(false);
    }).pipe(Effect.provide(McpBridgeReadiness.layer)),
  );

  it.effect("a wait a stop ends leaves the generation's listing to the next wait", () =>
    Effect.gen(function* () {
      const readiness = yield* McpBridgeReadiness.McpBridgeReadiness;
      const stopped = yield* Deferred.make<void>();
      const waiting = yield* readiness
        .awaitListed(threadId, "generation-1", "20 seconds")
        .pipe(Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))), Effect.forkChild);
      yield* Deferred.succeed(stopped, undefined);
      expect(yield* Fiber.join(waiting)).toBe(false);

      yield* readiness.markListed(threadId, "generation-1");
      expect(yield* readiness.awaitListed(threadId, "generation-1", "20 seconds")).toBe(true);
    }).pipe(Effect.provide(McpBridgeReadiness.layer)),
  );

  it.effect("forgets a closed runtime's generation, and a deleted thread's every one", () =>
    Effect.gen(function* () {
      const readiness = yield* McpBridgeReadiness.McpBridgeReadiness;
      yield* readiness.markListed(threadId, "generation-1");
      yield* readiness.markListed(threadId, "generation-2");
      yield* readiness.forget(threadId, "generation-1");
      expect(
        yield* readiness.awaitListed(threadId, "generation-1", "1 second").pipe(
          Effect.forkChild,
          Effect.tap(() => TestClock.adjust("1 second")),
          Effect.flatMap(Fiber.join),
        ),
      ).toBe(false);
      expect(yield* readiness.awaitListed(threadId, "generation-2", "1 second")).toBe(true);

      yield* readiness.forget(threadId);
      expect(
        yield* readiness.awaitListed(threadId, "generation-2", "1 second").pipe(
          Effect.forkChild,
          Effect.tap(() => TestClock.adjust("1 second")),
          Effect.flatMap(Fiber.join),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(McpBridgeReadiness.layer)),
  );
});
