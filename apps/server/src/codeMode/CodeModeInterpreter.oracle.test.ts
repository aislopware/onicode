import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { OniError, oniError, type ExecId } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { McpSchema } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpClientInput from "../mcp/McpClientInput.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTest from "../mcp/McpSessionRegistry.testkit.ts";
import * as CodeModeBreakers from "./CodeModeBreakers.ts";
import { cellReaders, type ExecContext, makeCells } from "./CodeModeContext.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import type { OpSpec } from "./CodeModeRegistry.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import {
  permissiveHubPolicyLayer,
  testExecContext,
  testOp,
  testRegistryLayer,
  testScope,
  testThreadId,
} from "./codeModeTestkit.ts";
import * as CodeModeVmRunner from "./CodeModeVmRunner.ts";
import * as CodeModeWorkers from "./CodeModeWorkers.ts";
import { BACKGROUND_WALL_MS } from "./CodeModeWorkers.ts";
import * as HubExecControl from "./HubExecControl.ts";

const HARD_END_AT = 10 * 60 * 60 * 1000;
const isOniError = Schema.is(OniError);

const layerFor = (ops: ReadonlyArray<OpSpec>) => {
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-interpreter" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const leaves = Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer);
  const interpreter = CodeModeInterpreter.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        testRegistryLayer(ops),
        permissiveHubPolicyLayer,
        CodeModeLanes.layer,
        CodeModeBreakers.layer,
      ),
    ),
    Layer.provideMerge(leaves),
  );
  return Layer.mergeAll(
    CodeModeWorkers.layer.pipe(
      Layer.provideMerge(interpreter),
      Layer.provideMerge(CodeModeVmRunner.layerInProcessWith(ops.map((op) => op.op))),
    ),
    HubExecControl.layer.pipe(Layer.provide(McpSessionRegistryTest.layer)),
  ).pipe(Layer.provideMerge(base));
};

const exec = (ctx: ExecContext, hardEndAt = HARD_END_AT) =>
  Effect.gen(function* () {
    const workers = yield* CodeModeWorkers.CodeModeWorkers;
    return yield* Effect.scoped(workers.exec({ ctx, source: ctx.manifest.source, hardEndAt }));
  });

const runScript = (code: string, overrides: Partial<ExecContext> = {}) =>
  exec(testExecContext(code, overrides));

const failureOf = <A>(exit: Exit.Exit<A, OniError>) => {
  assert.isTrue(Exit.isFailure(exit), "expected the exec to fail");
  const error = Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
  assert.isTrue(error !== undefined && error._tag === "Fail" && isOniError(error.error));
  return (error as { readonly error: OniError }).error;
};

const EchoInput = Schema.Struct({ n: Schema.Number });

describe("CodeModeInterpreter", () => {
  it.effect("refuses an op outside the manifest, also under an admitted wild prefix", () => {
    const ops = [
      testOp("oni.test.echo", (_ctx, args) => Effect.succeed(args), { inputSchema: EchoInput }),
      testOp("oni.test.other", () => Effect.succeed("ran")),
    ];
    return Effect.gen(function* () {
      const code = `const t = oni.test; return await t[["ot", "her"].join("")]({});`;
      const ctx = testExecContext(code);
      assert.deepEqual(ctx.manifest.wild, ["oni.test"]);
      const error = failureOf(
        yield* exec({ ...ctx, admitted: new Set(["oni.test.echo"]) }).pipe(Effect.exit),
      );
      assert.strictEqual(error.code, "permission_denied");
      assert.strictEqual(error.reason, "op_not_in_manifest");
      assert.strictEqual(error.tool, "oni.test.other");
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("passes the decoded arguments to run unchanged", () => {
    const seen: Array<unknown> = [];
    const ops = [
      testOp(
        "oni.test.echo",
        (_ctx, args) => Effect.sync(() => seen.push(args)).pipe(Effect.as({ ok: true })),
        { inputSchema: EchoInput },
      ),
    ];
    return Effect.gen(function* () {
      const outcome = yield* runScript(`return await oni.test.echo({ n: 7 });`);
      assert.deepEqual(outcome.value, { ok: true });
      assert.deepEqual(seen, [{ n: 7 }]);
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("charges 1 before decode and the rest after; a refused call stays at 1", () => {
    let costlyRuns = 0;
    const ops = [
      testOp("oni.test.echo", (_ctx, args) => Effect.succeed(args), { inputSchema: EchoInput }),
      testOp(
        "oni.test.costly",
        () =>
          Effect.sync(() => {
            costlyRuns += 1;
          }),
        { inputSchema: EchoInput, callCost: () => 5 },
      ),
    ];
    return Effect.gen(function* () {
      const capped = yield* runScript(`
        for (let i = 0; i < 997; i++) await oni.test.echo({ n: i });
        const reason = async (p) => { try { await p; return "ok"; } catch (e) { return e.reason; } };
        const costly = await reason(oni.test.costly({ n: 1 }));
        const a = await reason(oni.test.echo({ n: -1 }));
        const b = await reason(oni.test.echo({ n: -2 }));
        const c = await reason(oni.test.echo({ n: -3 }));
        return { costly, a, b, c };
      `);
      assert.deepEqual(capped.value, { costly: "call_cap", a: "ok", b: "ok", c: "call_cap" });
      assert.strictEqual(costlyRuns, 0);

      const decodeFailure = yield* runScript(`
        for (let i = 0; i < 998; i++) await oni.test.echo({ n: i });
        const reason = async (p) => { try { await p; return "ok"; } catch (e) { return e.reason; } };
        const bad = await reason(oni.test.echo({ n: "seven", extra: true }));
        const a = await reason(oni.test.echo({ n: -1 }));
        const b = await reason(oni.test.echo({ n: -2 }));
        return { bad, a, b };
      `);
      assert.deepEqual(decodeFailure.value, { bad: "decode_failed", a: "ok", b: "call_cap" });
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("lists every invalid field in a decode failure", () => {
    const ops = [
      testOp("oni.test.pair", () => Effect.void, {
        inputSchema: Schema.Struct({ a: Schema.Number, b: Schema.String }),
      }),
    ];
    return Effect.gen(function* () {
      const error = failureOf(
        yield* runScript(`return await oni.test.pair({ a: "x", b: 1 });`).pipe(Effect.exit),
      );
      assert.strictEqual(error.reason, "decode_failed");
      assert.include(error.message, `["a"]`);
      assert.include(error.message, `["b"]`);
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("runs a builtin op at most 12 at a time per exec", () =>
    Effect.gen(function* () {
      const full = yield* Deferred.make<void>();
      const active = { now: 0, max: 0 };
      const ops = [
        testOp(
          "oni.test.slow",
          () =>
            Effect.gen(function* () {
              active.now += 1;
              active.max = Math.max(active.max, active.now);
              if (active.now === 12) yield* Deferred.succeed(full, undefined);
              yield* Effect.sleep("10 millis");
              active.now -= 1;
            }),
          { tool: "oni_slow", inputSchema: EchoInput },
        ),
      ];
      yield* Effect.gen(function* () {
        const fiber = yield* runScript(`
          await Promise.all(Array.from({ length: 30 }, (_, n) => oni.test.slow({ n })));
          return "done";
        `).pipe(Effect.forkChild);
        yield* Deferred.await(full);
        yield* TestClock.adjust("1 second");
        assert.strictEqual((yield* Fiber.join(fiber)).value, "done");
        assert.strictEqual(active.max, 12);
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

  it.effect("stops an exec's writes once more than 50 ran and over 20% failed; reads go on", () => {
    const ops = [
      testOp(
        "oni.test.write",
        (_ctx, args) =>
          (args as { readonly n: number }).n % 4 === 0
            ? Effect.fail(oniError("conflict", "taken"))
            : Effect.succeed("ok"),
        { inputSchema: EchoInput, access: "write" },
      ),
      testOp("oni.test.read", () => Effect.succeed("ok"), { inputSchema: EchoInput }),
    ];
    return Effect.gen(function* () {
      const outcome = yield* runScript(`
        const reason = async (p) => { try { await p; return "ok"; } catch (e) { return e.reason ?? e.code; } };
        const seen = [];
        for (let n = 1; n <= 52; n++) seen.push(await reason(oni.test.write({ n })));
        return { fiftyFirst: seen[50], fiftySecond: seen[51], read: await reason(oni.test.read({ n: 1 })) };
      `);
      // 51 writes with 12 failures (23.5%) trip it before the 52nd.
      assert.deepEqual(outcome.value, {
        fiftyFirst: "ok",
        fiftySecond: "breaker_write_failures",
        read: "ok",
      });
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("refuses the 21st identical call; paging and polling ops are exempt", () => {
    const ops = [
      testOp("oni.test.echo", (_ctx, args) => Effect.succeed(args), { inputSchema: EchoInput }),
      testOp("oni.tasks.status", () => Effect.succeed("running"), { inputSchema: EchoInput }),
      testOp("oni.test.expect.visible", () => Effect.succeed(true), { inputSchema: EchoInput }),
    ];
    return Effect.gen(function* () {
      const outcome = yield* runScript(`
        const reason = async (p) => { try { await p; return "ok"; } catch (e) { return e.reason; } };
        const echo = [];
        for (let i = 0; i < 21; i++) echo.push(await reason(oni.test.echo({ n: 1 })));
        let exempt = 0;
        for (let i = 0; i < 25; i++) {
          if ((await reason(oni.tasks.status({ n: 1 }))) === "ok") exempt++;
          if ((await reason(oni.test.expect.visible({ n: 1 }))) === "ok") exempt++;
        }
        const reset = await reason(oni.test.echo({ n: 2 }));
        return { twentieth: echo[19], last: echo[20], exempt, reset };
      `);
      assert.deepEqual(outcome.value, {
        twentieth: "ok",
        last: "breaker_identical",
        exempt: 50,
        reset: "ok",
      });
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect(
    "an inner op sees no client input and no MCP client, and runs as the exec's scope",
    () => {
      const seen: Array<unknown> = [];
      const ops = [
        testOp("oni.test.probe", () =>
          Effect.gen(function* () {
            const input = yield* Effect.serviceOption(McpClientInput.McpClientInput);
            const client = yield* Effect.serviceOption(McpSchema.McpServerClient);
            const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
            seen.push({
              input: Option.isSome(input),
              client: Option.isSome(client),
              thread: Option.getOrUndefined(scope)?.thread?.threadId,
            });
          }),
        ),
      ];
      return Effect.gen(function* () {
        const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
        yield* runScript(`await oni.test.probe({});`).pipe(
          Effect.provideService(McpClientInput.McpClientInput, { request }),
        );
        assert.deepEqual(seen, [{ input: false, client: false, thread: testThreadId }]);
      }).pipe(Effect.provide(layerFor(ops)));
    },
  );

  it.effect("Stop interrupts the exec and its join fails stopped with the cause", () => {
    const started = Deferred.makeUnsafe<void>();
    let interrupted = false;
    const ops = [
      testOp("oni.test.hang", () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            }),
          ),
        ),
      ),
    ];
    return Effect.gen(function* () {
      const control = yield* HubExecControl.HubExecControl;
      const workers = yield* CodeModeWorkers.CodeModeWorkers;
      const ctx = testExecContext(`await oni.test.hang({}); return "never";`);
      const join = yield* control.launch(
        {
          execId: ctx.execId,
          threadId: ctx.threadId,
          runId: ctx.runId,
          cells: makeCells({ background: false, capabilities: ctx.capabilities() }),
          threadClosed: Effect.undefined,
        },
        workers.exec({ ctx, source: ctx.manifest.source, hardEndAt: HARD_END_AT }),
      );
      yield* Deferred.await(started);
      assert.isTrue(yield* control.hasActiveExec(ctx.threadId));
      yield* control.stop(ctx.execId, "steer_now");
      const error = failureOf(yield* join.pipe(Effect.exit));
      assert.strictEqual(error.code, "unavailable");
      assert.strictEqual(error.reason, "stopped");
      assert.deepEqual(error.data, { cause: "steer_now" });
      assert.isTrue(interrupted);
      assert.isFalse(yield* control.hasActiveExec(ctx.threadId));
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("ends at the wall deadline unless extendDeadline moves it", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<ExecId>();
      const ops = [
        testOp("oni.test.wait", (ctx) =>
          Queue.offer(started, ctx.execId).pipe(
            Effect.andThen(Effect.sleep("90 seconds")),
            Effect.as("woke"),
          ),
        ),
      ];
      yield* Effect.gen(function* () {
        const runner = yield* CodeModeVmRunner.CodeModeVmRunner;
        const unmoved = yield* exec(
          testExecContext(`return await oni.test.wait({});`),
          60_000,
        ).pipe(Effect.exit, Effect.forkChild);
        yield* Queue.take(started);
        yield* TestClock.adjust("61 seconds");
        assert.strictEqual(failureOf(yield* Fiber.join(unmoved)).reason, "exec_deadline");

        const moved = yield* exec(testExecContext(`return await oni.test.wait({});`), 121_000).pipe(
          Effect.forkChild,
        );
        const execId = yield* Queue.take(started);
        yield* runner.extendDeadline(execId, 61_000 + 5 * 60_000);
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual((yield* Fiber.join(moved)).value, "woke");
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

  it.effect("spills a reply too large for the VM and tombstones the oldest past 64 MiB", () => {
    const big = "x".repeat(13 * 1024 * 1024);
    const ops = [testOp("oni.test.big", () => Effect.succeed({ text: big }))];
    return Effect.gen(function* () {
      const spills = yield* CodeModeSpills.CodeModeSpills;
      const outcome = yield* runScript(`
        const paths = [];
        for (let i = 0; i < 6; i++) {
          try { await oni.test.big({}); } catch (e) { paths.push([e.reason, e.data.spilled, e.data.format]); }
        }
        return paths;
      `);
      const paths = outcome.value as ReadonlyArray<readonly [string, string, string]>;
      assert.strictEqual(paths.length, 6);
      for (const [reason, , format] of paths) {
        assert.strictEqual(reason, "spilled");
        assert.strictEqual(format, "json");
      }
      const oldest = failureOf(
        yield* spills.read(testThreadId, paths[0]![1], { length: 16 }).pipe(Effect.exit),
      );
      assert.strictEqual(oldest.code, "not_found");
      assert.strictEqual(oldest.reason, "spill_purged");
      const newest = yield* spills.read(testThreadId, paths[5]![1], { length: 9 });
      assert.strictEqual(newest.text, `{"text":"`);
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("fires 10,000 timers in (due, seq) order and re-arms after clearTimeout", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const ops = [testOp("oni.test.ready", () => Deferred.succeed(ready, undefined))];
      yield* Effect.gen(function* () {
        const fiber = yield* runScript(`
          const order = [];
          for (let seq = 0; seq < 10000; seq++) {
            const due = ((seq * 7919) % 1000) + 1;
            setTimeout(() => order.push(seq), due);
          }
          const t0 = Date.now();
          const fired = [];
          const first = setTimeout(() => fired.push("first"), 1500);
          setTimeout(() => fired.push(["second", Date.now() - t0]), 1700);
          clearTimeout(first);
          const done = new Promise((resolve) => setTimeout(resolve, 2000));
          await oni.test.ready({});
          await done;
          return { order, fired };
        `).pipe(Effect.forkChild);
        yield* Deferred.await(ready);
        yield* TestClock.adjust("5 seconds");
        const { order, fired } = (yield* Fiber.join(fiber)).value as {
          readonly order: ReadonlyArray<number>;
          readonly fired: ReadonlyArray<unknown>;
        };
        const due = (seq: number) => ((seq * 7919) % 1000) + 1;
        const expected = Array.from({ length: 10_000 }, (_, seq) => seq).toSorted(
          (a, b) => due(a) - due(b) || a - b,
        );
        assert.deepEqual(order, expected);
        assert.deepEqual(fired, [["second", 1700]]);
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

  it.effect(
    "canon 50 R5: a successful taint source sets the latch; a failed one or a plain read does not",
    () => {
      const ops = [
        testOp("oni.test.issue", () => Effect.succeed("untrusted"), { taintSource: true }),
        testOp("oni.test.missing", () => Effect.fail(oniError("not_found", "No such issue.")), {
          taintSource: true,
        }),
        testOp("oni.test.plain", () => Effect.succeed("ours")),
      ];
      const run = (code: string) => {
        const cells = makeCells({ background: false, capabilities: new Set() });
        return exec(testExecContext(code, cellReaders(cells))).pipe(
          Effect.map(() => cells.tainted.value),
        );
      };
      return Effect.gen(function* () {
        assert.isFalse(yield* run(`return await oni.test.plain({});`));
        assert.isFalse(
          yield* run(
            `try { await oni.test.missing({}); } catch {} return await oni.test.plain({});`,
          ),
        );
        assert.isTrue(yield* run(`await oni.test.issue({}); return 1;`));
      }).pipe(Effect.provide(layerFor(ops)));
    },
  );

  it.effect("inner calls run under the exec's live capabilities and its codeExec id", () => {
    const seen: Array<{ readonly capabilities: Array<string>; readonly execId: unknown }> = [];
    const cells = makeCells({ background: true, capabilities: new Set(["code-mode", "preview"]) });
    const ops = [
      testOp("oni.test.scope", () =>
        Effect.gen(function* () {
          const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
          if (scope._tag === "Some") {
            seen.push({
              capabilities: [...scope.value.capabilities],
              execId: scope.value.codeExec?.execId,
            });
          }
          // A newer credential narrowed the exec between its calls.
          cells.capabilities.value = new Set(["code-mode"]);
        }),
      ),
    ];
    return Effect.gen(function* () {
      const ctx = testExecContext(
        `await oni.test.scope({}); await oni.test.scope({}); return 1;`,
        cellReaders(cells),
      );
      yield* exec(ctx);
      assert.deepEqual(seen, [
        { capabilities: ["code-mode", "preview"], execId: ctx.execId },
        { capabilities: ["code-mode"], execId: ctx.execId },
      ]);
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("a hiddenFromSubagents op refuses in a delegated child on a stable list too", () => {
    const ops = [
      testOp("oni.pullRequests.watch", () => Effect.succeed("watching"), {
        tool: "watch_pull_request",
        access: "write",
      }),
    ];
    const code = `return await oni.pullRequests.watch({});`;
    const stable = { ...testScope, toolList: "stable" as const };
    const child = { ...stable, thread: { ...testScope.thread, subagent: true } };
    return Effect.gen(function* () {
      for (const scope of [child, { ...child, toolList: undefined }]) {
        const error = failureOf(yield* exec(testExecContext(code, { scope })).pipe(Effect.exit));
        assert.strictEqual(error.reason, "hidden_in_thread", String(scope.toolList));
      }
      assert.strictEqual((yield* exec(testExecContext(code, { scope: stable }))).value, "watching");
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("a background exec gets the 10,000-call cap and runs until its 6 h deadline", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<ExecId>();
      const ops = [
        testOp("oni.test.echo", (_ctx, args) => Effect.succeed(args), { inputSchema: EchoInput }),
        testOp("oni.test.wait", (ctx) =>
          Queue.offer(started, ctx.execId).pipe(Effect.andThen(Effect.never)),
        ),
      ];
      const background = (code: string) =>
        testExecContext(
          code,
          cellReaders(makeCells({ background: true, capabilities: new Set(["code-mode"]) })),
        );
      yield* Effect.gen(function* () {
        const many = yield* exec(
          background(
            `let n = 0; for (let i = 0; i < 1001; i++) { await oni.test.echo({ n: i }); n++; } return n;`,
          ),
        );
        assert.strictEqual(many.value, 1001);
        const long = yield* exec(
          background(`return await oni.test.wait({});`),
          BACKGROUND_WALL_MS,
        ).pipe(Effect.exit, Effect.forkChild);
        yield* Queue.take(started);
        yield* TestClock.adjust("61 minutes");
        assert.isUndefined(long.pollUnsafe());
        yield* TestClock.adjust(BACKGROUND_WALL_MS - 61 * 60_000);
        assert.strictEqual(failureOf(yield* Fiber.join(long)).reason, "exec_deadline");
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );
});
