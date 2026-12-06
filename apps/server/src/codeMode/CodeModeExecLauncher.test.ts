import { assert, describe, it } from "@effect/vitest";
import { type ExecId, oniError, type OniError, type RunCodeEnvelope } from "@onicode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { TestClock } from "effect/testing";

import * as CodeExecRecorder from "./CodeExecRecorder.ts";
import { cellReaders, makeCells } from "./CodeModeContext.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { testExecContext } from "./codeModeTestkit.ts";
import * as CodeModeVmRunner from "./CodeModeVmRunner.ts";
import { BACKGROUND_WALL_MS } from "./CodeModeWorkers.ts";
import * as HubExecControl from "./HubExecControl.ts";

type Recorded =
  | readonly ["started", ExecId, boolean]
  | readonly ["ended", ExecId, CodeExecRecorder.CodeExecEnd["status"], boolean]
  | readonly ["extend", ExecId, number];

const layerWith = (log: Queue.Queue<Recorded>) =>
  CodeModeExecLauncher.layer.pipe(
    Layer.provideMerge(HubExecControl.layer),
    Layer.provide(
      Layer.succeed(
        CodeExecRecorder.CodeExecRecorder,
        CodeExecRecorder.CodeExecRecorder.of({
          started: (input) =>
            Queue.offer(log, ["started", input.execId, input.queued]).pipe(Effect.asVoid),
          progress: () => Effect.void,
          ended: (execId, end) =>
            Queue.offer(log, ["ended", execId, end.status, end.tainted]).pipe(Effect.asVoid),
        }),
      ),
    ),
    Layer.provide(
      Layer.mock(CodeModeVmRunner.CodeModeVmRunner)({
        extendDeadline: (execId, endAt) =>
          Queue.offer(log, ["extend", execId, endAt]).pipe(Effect.asVoid),
      }),
    ),
    Layer.provide(
      Layer.mock(CodeModeInterpreter.CodeModeInterpreter)({
        journal: (ctx) => ({ execId: ctx.execId, rows: [], text: "" }),
        calls: () => [],
        callCount: () => 3,
      }),
    ),
    Layer.provide(
      Layer.mock(CodeModeSpills.CodeModeSpills)({
        admit: CodeModeSpills.admitReply,
        spill: () => Effect.succeed({ path: "/spills/x.json", bytes: 1, format: "json" as const }),
      }),
    ),
  );

/** An exec the test ends: `finish` succeeds it with `value`. */
const controlled = Effect.fnUntraced(function* (background: boolean) {
  const cells = makeCells({ background, capabilities: new Set(["code-mode"]) });
  const ctx = testExecContext("return 1;", cellReaders(cells));
  const release = yield* Deferred.make<string, OniError>();
  return {
    ctx,
    cells,
    release,
    input: {
      ctx,
      cells,
      code: "// poll\nreturn 1;",
      arrivedAt: 0,
      foregroundDeadline: 60 * 60_000,
      threadClosed: Effect.undefined,
      exec: Deferred.await(release),
      reply: (exit: Exit.Exit<string, OniError>): Effect.Effect<RunCodeEnvelope> =>
        Effect.succeed(
          Exit.isSuccess(exit)
            ? { ok: true, execId: ctx.execId, text: exit.value }
            : { ok: false, execId: ctx.execId, error: oniError("internal", "failed") },
        ),
      envelopeOf: (envelope: RunCodeEnvelope) => envelope,
    } satisfies CodeModeExecLauncher.LaunchExecInput<string, RunCodeEnvelope>,
  };
});

describe("CodeModeExecLauncher", () => {
  it.effect("a foreground exec that ends in time answers with its result and records nothing", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const exec = yield* controlled(false);
        const fiber = yield* launcher.run(exec.input).pipe(Effect.forkChild);
        yield* Deferred.succeed(exec.release, "done");
        const outcome = yield* Fiber.join(fiber);
        assert.deepEqual(outcome, {
          _tag: "Replied",
          reply: { ok: true, execId: exec.ctx.execId, text: "done" },
        });
        assert.strictEqual(yield* Queue.size(log), 0);
      }).pipe(Effect.provide(layerWith(log)));
    }),
  );

  it.effect(
    "a foreground exec detaches at deadline − 30 s, keeps its taint, and wakes when done",
    () =>
      Effect.gen(function* () {
        const log = yield* Queue.unbounded<Recorded>();
        yield* Effect.gen(function* () {
          const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
          const exec = yield* controlled(false);
          exec.ctx.markTainted();
          const fiber = yield* launcher.run(exec.input).pipe(Effect.forkChild);
          yield* TestClock.adjust(
            exec.input.foregroundDeadline - CodeModeExecLauncher.DETACH_BEFORE_DEADLINE_MS,
          );
          const outcome = yield* Fiber.join(fiber);
          assert.strictEqual(outcome._tag === "Answered" && outcome.envelope.detached, true);
          assert.isUndefined(outcome._tag === "Answered" ? outcome.envelope.waitingOn : "replied");
          assert.isTrue(exec.ctx.isBackground());
          // The item and the 6 h deadline exist before the reply.
          assert.deepEqual(yield* Queue.takeAll(log), [
            ["extend", exec.ctx.execId, exec.input.arrivedAt + BACKGROUND_WALL_MS],
            ["started", exec.ctx.execId, false],
          ]);
          yield* Deferred.succeed(exec.release, "late");
          assert.deepEqual(yield* Queue.take(log), ["ended", exec.ctx.execId, "completed", true]);
        }).pipe(Effect.provide(layerWith(log)));
      }),
  );

  it.effect("an input-request detach answers detached with the call it waits on", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const hub = yield* HubExecControl.HubExecControl;
        const exec = yield* controlled(false);
        const waitingOn = { server: "linear", tool: "create_issue" };
        // The upstream adapter detaches from inside the script, then waits for the answer.
        const outcome = yield* launcher.run({
          ...exec.input,
          exec: hub
            .detach(exec.ctx.execId, "input_request", waitingOn)
            .pipe(Effect.andThen(Deferred.await(exec.release))),
        });
        assert.deepEqual(
          outcome._tag === "Answered"
            ? [outcome.envelope.detached, outcome.envelope.waitingOn]
            : [],
          [true, waitingOn],
        );
        assert.deepEqual(yield* Queue.takeAll(log), [
          ["extend", exec.ctx.execId, exec.input.arrivedAt + BACKGROUND_WALL_MS],
          ["started", exec.ctx.execId, false],
        ]);
        yield* Deferred.succeed(exec.release, "answered");
        assert.deepEqual(yield* Queue.take(log), ["ended", exec.ctx.execId, "completed", false]);
      }).pipe(Effect.provide(layerWith(log)));
    }),
  );

  it.effect("a background exec answers running at once; archive records it cancelled", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const hub = yield* HubExecControl.HubExecControl;
        const exec = yield* controlled(true);
        const outcome = yield* launcher.run(exec.input);
        assert.deepEqual(outcome, {
          _tag: "Answered",
          envelope: { ok: true, execId: exec.ctx.execId, status: "running" },
        });
        assert.deepEqual(yield* Queue.take(log), ["started", exec.ctx.execId, false]);
        yield* hub.stopThread(exec.ctx.threadId, "archive");
        assert.deepEqual(yield* Queue.take(log), ["ended", exec.ctx.execId, "cancelled", false]);
      }).pipe(Effect.provide(layerWith(log)));
    }),
  );

  it("the watcher records nothing for stop, delete and shutdown; cancelled for other stops", () => {
    const stopped = (cause: string) =>
      Exit.fail(oniError("unavailable", "stopped", { reason: "stopped", data: { cause } }));
    for (const cause of ["stop", "delete", "shutdown"]) {
      assert.strictEqual(CodeModeExecLauncher.watcherOutcome(stopped(cause)), "nothing", cause);
    }
    for (const cause of ["archive", "rollback", "scheduled", "exec_stop", "code_mode_off"]) {
      assert.strictEqual(CodeModeExecLauncher.watcherOutcome(stopped(cause)), "cancelled", cause);
    }
    assert.strictEqual(CodeModeExecLauncher.watcherOutcome(Exit.succeed(1)), "result");
    assert.strictEqual(
      CodeModeExecLauncher.watcherOutcome(
        Exit.fail(oniError("unavailable", "6 h", { reason: "exec_deadline" })),
      ),
      "result",
    );
  });
});
