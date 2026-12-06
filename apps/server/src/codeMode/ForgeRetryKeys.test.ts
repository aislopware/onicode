import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { testScope } from "./codeModeTestkit.ts";
import * as ForgeRetryKeys from "./ForgeRetryKeys.ts";

const OP = "pull_request_create";

const harness = Effect.gen(function* () {
  const keys = yield* ForgeRetryKeys.ForgeRetryKeys;
  let runs = 0;
  const create = (
    clientRequestId: string | undefined,
    effect: Effect.Effect<string, string> = Effect.succeed("pr"),
    scope: McpInvocationContext.McpInvocationScope = testScope,
  ) =>
    ForgeRetryKeys.withCallerForgeRetryKey(
      keys,
      OP,
      clientRequestId,
      Effect.suspend(() => {
        runs += 1;
        return effect.pipe(Effect.map((value) => `${value}-${runs}`));
      }),
    ).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));
  return { create, runs: () => runs };
}).pipe(Effect.provide(ForgeRetryKeys.layer));

const failure = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    : undefined;

describe("ForgeRetryKeys", () => {
  it.effect("a retry with the same key replays the first success until the key expires", () =>
    Effect.gen(function* () {
      const { create, runs } = yield* harness;
      assert.strictEqual(yield* create("k1"), "pr-1");
      assert.strictEqual(yield* create("k1"), "pr-1");
      assert.strictEqual(yield* create("k2"), "pr-2");
      assert.strictEqual(runs(), 2);

      yield* TestClock.adjust(ForgeRetryKeys.FORGE_RETRY_KEY_TTL_MS - 1);
      assert.strictEqual(yield* create("k1"), "pr-1");
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* create("k1"), "pr-3");
    }),
  );

  it.effect("a retry while the first call runs is in flight; a failure frees the key", () =>
    Effect.gen(function* () {
      const { create, runs } = yield* harness;
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<string, string>();
      const first = yield* create(
        "k1",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(finish))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);

      const retry = yield* create("k1").pipe(Effect.exit);
      const inFlight = failure(retry);
      assert.instanceOf(inFlight, ForgeRetryKeys.ForgeRetryInFlightError);
      assert.include(inFlight.message, "Read its result before you retry");

      yield* Deferred.fail(finish, "forge down");
      assert.isTrue(Exit.isFailure(yield* Fiber.await(first)));
      assert.strictEqual(yield* create("k1"), "pr-2");
      assert.strictEqual(runs(), 2);
    }),
  );

  it.effect("an interrupt between the claim and the call frees the key", () =>
    Effect.gen(function* () {
      const keys = yield* ForgeRetryKeys.ForgeRetryKeys;
      const claimed = yield* Deferred.make<void>();
      const yieldingKeys: ForgeRetryKeys.ForgeRetryKeys["Service"] = {
        claim: (...args) =>
          keys.claim(...args).pipe(
            Effect.tap(() => Deferred.succeed(claimed, undefined)),
            Effect.tap(() => Effect.yieldNow),
          ),
      };
      const create = (service: ForgeRetryKeys.ForgeRetryKeys["Service"], value: string) =>
        ForgeRetryKeys.withCallerForgeRetryKey(service, OP, "k1", Effect.succeed(value)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, testScope),
        );
      const first = yield* create(yieldingKeys, "first").pipe(Effect.forkChild);
      yield* Deferred.await(claimed);
      yield* Fiber.interrupt(first);
      assert.strictEqual(yield* create(keys, "second"), "second");
    }).pipe(Effect.provide(ForgeRetryKeys.layer)),
  );

  it.effect("without a clientRequestId, or a calling thread, every call runs", () =>
    Effect.gen(function* () {
      const { create, runs } = yield* harness;
      yield* create(undefined);
      yield* create(undefined);
      const threadless = { ...testScope, thread: undefined };
      yield* create("k1", Effect.succeed("pr"), threadless);
      yield* create("k1", Effect.succeed("pr"), threadless);
      assert.strictEqual(runs(), 4);
    }),
  );
});
