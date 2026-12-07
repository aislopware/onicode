import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { OniError } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { McpSchema } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpClientInput from "../mcp/McpClientInput.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTest from "../mcp/McpSessionRegistry.testkit.ts";
import { cellReaders, type ExecContext, makeCells } from "./CodeModeContext.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeLanes from "./CodeModeLanes.ts";
import * as CodeModeMedia from "./CodeModeMedia.ts";
import type { OpSpec } from "./CodeModeRegistry.ts";
import { CodeModeRunner } from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { EXEC_RECORDED_CALLS } from "./CodeModeStateStore.ts";
import {
  testExecContext,
  testOp,
  testRegistryLayer,
  testRunnerLayer,
  testScope,
  testThreadId,
} from "./codeModeTestkit.ts";
import * as HubExecControl from "./HubExecControl.ts";

const isOniError = Schema.is(OniError);
const HANG = "await oni.test.hang({});";

const layerFor = (ops: ReadonlyArray<OpSpec>) => {
  const base = ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-interpreter" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  );
  const interpreter = CodeModeInterpreter.layer.pipe(
    Layer.provide(Layer.mergeAll(testRegistryLayer(ops), CodeModeLanes.layer)),
    Layer.provideMerge(Layer.mergeAll(CodeModeSpills.layer, CodeModeMedia.layer)),
  );
  return Layer.mergeAll(
    testRunnerLayer({ [HANG]: ({ call }) => call("oni.test.hang") }).pipe(
      Layer.provideMerge(interpreter),
    ),
    HubExecControl.layer.pipe(Layer.provide(McpSessionRegistryTest.layer)),
  ).pipe(Layer.provideMerge(base));
};

let seq = 0;

/** One gate call, as the script's process sends it; JSON replies are unwrapped. */
const call = (ctx: ExecContext, op: string, args: unknown = {}) =>
  Effect.gen(function* () {
    const interpreter = yield* CodeModeInterpreter.CodeModeInterpreter;
    seq += 1;
    const reply = yield* interpreter.gate(ctx, { execId: ctx.execId, seq, op, args });
    return reply.value;
  });

const failureOf = <A>(exit: Exit.Exit<A, OniError>) => {
  assert.isTrue(Exit.isFailure(exit), "expected the call to fail");
  const error = Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")
    : undefined;
  assert.isTrue(error !== undefined && error._tag === "Fail" && isOniError(error.error));
  return (error as { readonly error: OniError }).error;
};

const EchoInput = Schema.Struct({ n: Schema.Number });

interface SpillData {
  readonly spilled: string;
  readonly bytes: number;
  readonly format: string;
}

describe("CodeModeInterpreter", () => {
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
      assert.deepEqual(yield* call(testExecContext(), "oni.test.echo", { n: 7 }), { ok: true });
      assert.deepEqual(seen, [{ n: 7 }]);
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("lists every invalid field in a decode failure, and rejects extra ones", () => {
    const ops = [
      testOp("oni.test.pair", () => Effect.void, {
        inputSchema: Schema.Struct({ a: Schema.Number, b: Schema.String }),
      }),
    ];
    return Effect.gen(function* () {
      const ctx = testExecContext();
      const error = failureOf(
        yield* call(ctx, "oni.test.pair", { a: "x", b: 1 }).pipe(Effect.exit),
      );
      assert.strictEqual(error.reason, "decode_failed");
      assert.include(error.message, `["a"]`);
      assert.include(error.message, `["b"]`);
      const extra = failureOf(
        yield* call(ctx, "oni.test.pair", { a: 1, b: "x", c: true }).pipe(Effect.exit),
      );
      assert.strictEqual(extra.reason, "decode_failed");
      assert.strictEqual(extra.hint, "oni.test.pair takes { a: number; b: string }");
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("an unknown name is not_found; an unrouted mcp server is unreachable", () =>
    Effect.gen(function* () {
      const ctx = testExecContext();
      const unknown = failureOf(yield* call(ctx, "oni.test.nope").pipe(Effect.exit));
      assert.deepEqual([unknown.code, unknown.tool], ["not_found", "oni.test.nope"]);
      const upstream = failureOf(yield* call(ctx, "mcp.linear.list_issues").pipe(Effect.exit));
      assert.deepEqual([upstream.code, upstream.reason], ["unavailable", "upstream_unreachable"]);
    }).pipe(Effect.provide(layerFor([]))),
  );

  it.effect("a directOnly op is refused at call time as hidden in the thread", () => {
    let runs = 0;
    const ops = [
      testOp(
        "oni.test.direct",
        () =>
          Effect.sync(() => {
            runs += 1;
          }),
        { directOnly: true },
      ),
    ];
    return Effect.gen(function* () {
      const error = failureOf(yield* call(testExecContext(), "oni.test.direct").pipe(Effect.exit));
      assert.deepEqual(
        [error.code, error.reason, error.tool],
        ["permission_denied", "hidden_in_thread", "oni.test.direct"],
      );
      assert.strictEqual(runs, 0);
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("journals every call, refusals included, and records JSON results", () => {
    const ops = [
      testOp("oni.test.echo", (_ctx, args) => Effect.succeed(args), { inputSchema: EchoInput }),
    ];
    return Effect.gen(function* () {
      const interpreter = yield* CodeModeInterpreter.CodeModeInterpreter;
      const ctx = testExecContext();
      yield* call(ctx, "oni.test.echo", { n: 1 });
      yield* call(ctx, "oni.test.echo", { n: "x" }).pipe(Effect.exit);
      assert.strictEqual(interpreter.callCount(ctx), 2);
      assert.deepEqual(
        interpreter.journal(ctx).rows.map((row) => [row.op, row.outcome]),
        [
          ["oni.test.echo", "ok"],
          ["oni.test.echo", "invalid_arguments"],
        ],
      );
      const [ok, refused] = interpreter.calls(ctx);
      assert.deepEqual([ok?.status, refused?.status], ["ok", "invalid_arguments"]);
      // One tag byte, 0 for JSON, then the reply as JSON text.
      assert.deepEqual(ok?.result?.[0], 0);
      assert.strictEqual(new TextDecoder().decode(ok?.result?.subarray(1)), `{"n":1}`);
      assert.isUndefined(refused?.result);
      // A long-running script keeps only its newest calls.
      yield* Effect.forEach(Array.from({ length: EXEC_RECORDED_CALLS }), (_, n) =>
        call(ctx, "oni.test.echo", { n }),
      );
      const kept = interpreter.calls(ctx);
      assert.strictEqual(kept.length, EXEC_RECORDED_CALLS);
      assert.strictEqual(kept[0]!.seq, refused!.seq + 1);
      assert.strictEqual(kept.at(-1)!.seq - kept[0]!.seq + 1, EXEC_RECORDED_CALLS);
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
        const ctx = testExecContext();
        const fiber = yield* Effect.forEach(
          Array.from({ length: 30 }, (_, n) => n),
          (n) => call(ctx, "oni.test.slow", { n }),
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(full);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
        assert.strictEqual(active.max, 12);
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

  it.effect("interrupting one call ends only that call", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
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
        testOp("oni.test.wait", () => Deferred.await(release).pipe(Effect.as("released"))),
      ];
      yield* Effect.gen(function* () {
        const ctx = testExecContext();
        const hanging = yield* call(ctx, "oni.test.hang").pipe(Effect.forkChild);
        const waiting = yield* call(ctx, "oni.test.wait").pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(hanging);
        assert.isTrue(interrupted);
        yield* Deferred.succeed(release, undefined);
        assert.strictEqual(yield* Fiber.join(waiting), "released");
      }).pipe(Effect.provide(layerFor(ops)));
    }),
  );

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
        yield* call(testExecContext(), "oni.test.probe").pipe(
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
      const runner = yield* CodeModeRunner;
      const ctx = testExecContext();
      const join = yield* control.launch(
        {
          execId: ctx.execId,
          threadId: ctx.threadId,
          runId: ctx.runId,
          cells: makeCells({ background: false, capabilities: ctx.capabilities() }),
          threadClosed: Effect.undefined,
        },
        runner.exec({ ctx, source: HANG, hardEndAt: Number.MAX_SAFE_INTEGER }),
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

  it.effect("spills a reply over 12 MiB and tombstones the oldest past 64 MiB", () => {
    const big = "x".repeat(13 * 1024 * 1024);
    const ops = [testOp("oni.test.big", () => Effect.succeed({ text: big }))];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ctx = testExecContext();
      const spilled: Array<SpillData> = [];
      for (let index = 0; index < 6; index += 1) {
        const error = failureOf(yield* call(ctx, "oni.test.big").pipe(Effect.exit));
        assert.deepEqual([error.code, error.reason], ["result_too_large", "spilled"]);
        const data = error.data as SpillData;
        assert.strictEqual(data.format, "json");
        assert.include(error.hint ?? "", `await Bun.file(${JSON.stringify(data.spilled)}).json()`);
        spilled.push(data);
      }
      const oldest = spilled[0]!;
      assert.strictEqual(
        yield* fs.readFileString(oldest.spilled),
        CodeModeSpills.spillTombstone(oldest.bytes),
      );
      const newest = yield* fs.readFileString(spilled[5]!.spilled);
      assert.isTrue(newest.startsWith(`{"text":"`));
    }).pipe(Effect.provide(layerFor(ops)));
  });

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
      const ctx = testExecContext(cellReaders(cells));
      yield* call(ctx, "oni.test.scope");
      yield* call(ctx, "oni.test.scope");
      assert.deepEqual(seen, [
        { capabilities: ["code-mode", "preview"], execId: ctx.execId },
        { capabilities: ["code-mode"], execId: ctx.execId },
      ]);
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("an op hidden by the forge or links gate says how to open it", () => {
    const ops = [
      testOp("oni.pullRequests.list", () => Effect.succeed([]), { tool: "pull_request_list" }),
      testOp("oni.environment.links", () => Effect.succeed([]), { tool: "oni_environment_links" }),
    ];
    return Effect.gen(function* () {
      for (const [scope, op, hint] of [
        [
          { ...testScope, forge: false },
          "oni.pullRequests.list",
          CodeModeInterpreter.THREAD_GATE_HINTS.forge,
        ],
        [
          { ...testScope, linkedEnvironments: false },
          "oni.environment.links",
          CodeModeInterpreter.THREAD_GATE_HINTS.links,
        ],
      ] as const) {
        const error = failureOf(yield* call(testExecContext({ scope }), op).pipe(Effect.exit));
        assert.deepEqual([error.reason, error.hint], ["hidden_in_thread", hint]);
      }
    }).pipe(Effect.provide(layerFor(ops)));
  });

  it.effect("a hiddenFromSubagents op refuses in a delegated child on a stable list too", () => {
    const ops = [
      testOp("oni.pullRequests.watch", () => Effect.succeed("watching"), {
        tool: "watch_pull_request",
        access: "write",
      }),
    ];
    const stable = { ...testScope, toolList: "stable" as const };
    const child = { ...stable, thread: { ...testScope.thread, subagent: true } };
    return Effect.gen(function* () {
      for (const scope of [child, { ...child, toolList: undefined }]) {
        const error = failureOf(
          yield* call(testExecContext({ scope }), "oni.pullRequests.watch").pipe(Effect.exit),
        );
        assert.strictEqual(error.reason, "hidden_in_thread", String(scope.toolList));
      }
      assert.strictEqual(
        yield* call(testExecContext({ scope: stable }), "oni.pullRequests.watch"),
        "watching",
      );
    }).pipe(Effect.provide(layerFor(ops)));
  });
});
