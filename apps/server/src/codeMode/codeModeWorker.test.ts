import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { OniError } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { CODE_MODE_WRAP_HEADER } from "./CodeModeManifestAnalyser.ts";
import { testExecContext } from "./codeModeTestkit.ts";
import * as CodeModeVmRunner from "./CodeModeVmRunner.ts";

const isOniError = Schema.is(OniError);
const layer = CodeModeVmRunner.layerWorker.pipe(Layer.provide(NodeServices.layer));

type Gate = CodeModeVmRunner.VmRunInput["gate"];
const reply: Gate = () => Effect.succeed({ _tag: "Json", value: { threads: [] } });

const run = (
  code: string,
  options: {
    readonly gate?: Gate;
    readonly limits?: Partial<CodeModeVmRunner.VmLimits>;
    readonly raw?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
    const ctx = testExecContext(options.raw === true ? "return 1;" : code);
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.scoped(
      runner.run({
        execId: ctx.execId,
        source: options.raw === true ? code : ctx.manifest.source,
        lineMap: options.raw === true ? undefined : ctx.manifest.lineMap,
        gate: options.gate ?? reply,
        limits: { ...CodeModeVmRunner.CODE_MODE_VM_LIMITS, endAt: now + 60_000, ...options.limits },
      }),
    );
  });

const failureOf = <A>(exit: Exit.Exit<A, OniError>) => {
  const failure = Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
  if (failure?._tag !== "Fail" || !isOniError(failure.error)) {
    throw new Error(`expected an OniError failure, got ${String(exit)}`);
  }
  return failure.error;
};

describe("codeModeWorker", () => {
  it.live("returns the script's value and console output through a gate call", () =>
    Effect.gen(function* () {
      const outcome = yield* run(
        `const page = await oni.threads.list({});\nconsole.log("seen", page.threads.length);\nreturn { count: page.threads.length };`,
      );
      assert.deepEqual(outcome.value, { count: 0 });
      assert.include(outcome.logs, "seen 0");
    }).pipe(Effect.provide(layer)),
  );

  it.live("maps a compile error and a thrown error to their source lines", () =>
    Effect.gen(function* () {
      const compile = failureOf(
        yield* run(`${CODE_MODE_WRAP_HEADER}\nconst ok = 1;\nconst x = ;\n}`, { raw: true }).pipe(
          Effect.exit,
        ),
      );
      assert.strictEqual(compile.code, "invalid_arguments");
      assert.strictEqual(compile.reason, "compile_error");
      assert.strictEqual((compile.data as { line?: number }).line, 3);

      const threw = failureOf(
        yield* run(`const a = 1;\nconst b = 2;\nthrow new TypeError("boom " + (a + b));`).pipe(
          Effect.exit,
        ),
      );
      assert.strictEqual(threw.reason, "script_threw");
      assert.deepInclude(threw.data as object, { name: "TypeError", message: "boom 3", line: 3 });
    }).pipe(Effect.provide(layer)),
  );

  it.live("ends a script past its CPU or heap limit, and one that awaits nothing", () =>
    Effect.gen(function* () {
      const cpu = failureOf(yield* run(`for (;;) {}`, { limits: { cpuMs: 50 } }).pipe(Effect.exit));
      assert.strictEqual(cpu.reason, "cpu_limit");

      const heap = failureOf(
        yield* run(`const kept = [];\nfor (;;) kept.push("x".repeat(1024) + kept.length);`, {
          limits: { heapBytes: 8 * 1024 * 1024 },
        }).pipe(Effect.exit),
      );
      assert.strictEqual(heap.reason, "memory_limit");

      const deadlock = failureOf(
        yield* run(`await new Promise(() => {});\nreturn 1;`).pipe(Effect.exit),
      );
      assert.strictEqual(deadlock.reason, "deadlock");
    }).pipe(Effect.provide(layer)),
  );

  it.live("interrupting the run stops a script waiting on a call", () =>
    Effect.gen(function* () {
      const called = yield* Deferred.make<void>();
      const fiber = yield* run(`await oni.threads.list({});\nreturn "never";`, {
        gate: () => Deferred.succeed(called, undefined).pipe(Effect.andThen(Effect.never)),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(called);
      yield* Fiber.interrupt(fiber);
      assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)));
    }).pipe(Effect.provide(layer)),
  );

  it.live("extendDeadline moves a 200 ms deadline; an unmoved one ends exec_deadline", () =>
    Effect.gen(function* () {
      const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
      const code = `await oni.threads.list({});\nawait new Promise((resolve) => setTimeout(resolve, 400));\nreturn "late";`;
      const deadline = (yield* Clock.currentTimeMillis) + 200;

      const unmoved = failureOf(
        yield* run(code, { limits: { endAt: deadline } }).pipe(Effect.exit),
      );
      assert.strictEqual(unmoved.reason, "exec_deadline");

      const moved = yield* run(code, {
        limits: { endAt: (yield* Clock.currentTimeMillis) + 200 },
        gate: (message) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => runner.extendDeadline(message.execId, now + 10_000)),
            Effect.andThen(reply(message)),
          ),
      });
      assert.strictEqual(moved.value, "late");
    }).pipe(Effect.provide(layer)),
  );
});
