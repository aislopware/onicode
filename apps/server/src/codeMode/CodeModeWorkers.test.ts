import { ExecId, OniError } from "@onicode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import type { ExecContext } from "./CodeModeContext.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeVmRunner from "./CodeModeVmRunner.ts";
import * as CodeModeWorkers from "./CodeModeWorkers.ts";

const isOniError = Schema.is(OniError);

const ctx = (name: string) =>
  ({
    execId: ExecId.make(`exec-${name}`),
    manifest: { lineMap: [] },
    isBackground: () => false,
  }) as unknown as ExecContext;

const reasonOf = (exit: Exit.Exit<unknown, unknown>) => {
  const failure = Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
  return failure?._tag === "Fail" && isOniError(failure.error) ? failure.error.reason : undefined;
};

describe("CodeModeWorkers", () => {
  it.effect("holds four execs, queues a fifth until a scope closes or its wait ends", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const layer = CodeModeWorkers.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(CodeModeVmRunner.CodeModeVmRunner)({
              // Each exec holds its permits until its fiber is interrupted.
              run: (input) => Queue.offer(started, input.execId).pipe(Effect.andThen(Effect.never)),
            }),
            Layer.mock(CodeModeInterpreter.CodeModeInterpreter)({
              journal: (ctx) => ({ execId: ctx.execId, rows: [], text: "" }),
              callCount: () => 0,
              calls: () => [],
            }),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const workers = yield* CodeModeWorkers.CodeModeWorkers;
        const now = yield* Clock.currentTimeMillis;
        const start = (name: string, hardEndAt = now + 60 * 60 * 1000) =>
          Effect.forkChild(Effect.scoped(workers.exec({ ctx: ctx(name), source: "", hardEndAt })));
        const held = yield* Effect.forEach(["1", "2", "3", "4"], (name) => start(name));
        assert.sameMembers(yield* Queue.takeN(started, 4), [
          "exec-1",
          "exec-2",
          "exec-3",
          "exec-4",
        ]);

        // The wait ends at 30 s, or at an earlier hard end.
        const fifth = yield* start("5");
        const early = yield* start("early", now + 5_000);
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual(reasonOf(yield* Fiber.await(early)), "memory_queue_timeout");
        yield* TestClock.adjust("25 seconds");
        assert.strictEqual(reasonOf(yield* Fiber.await(fifth)), "memory_queue_timeout");
        assert.strictEqual(yield* Queue.size(started), 0);

        // A closed scope returns its permits to the next exec in line.
        const queued = yield* start("queued");
        yield* Fiber.interrupt(held[0]!);
        assert.strictEqual(yield* Queue.take(started), "exec-queued");
        yield* Fiber.interrupt(queued);
      }).pipe(Effect.provide(layer));
    }),
  );
});
