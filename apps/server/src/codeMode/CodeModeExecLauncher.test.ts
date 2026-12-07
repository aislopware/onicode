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
import * as CodeModeRunner from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { testExecContext } from "./codeModeTestkit.ts";
import * as HubExecControl from "./HubExecControl.ts";

type Recorded =
  | readonly ["started", ExecId, boolean]
  | readonly ["ended", ExecId, CodeExecRecorder.CodeExecEnd["status"]]
  | readonly ["extend", ExecId, number]
  | readonly ["forget", ExecId]
  | readonly ["discard", ExecId]
  | readonly ["progress", ExecId, CodeExecRecorder.CodeExecProgress | undefined, number];

interface LayerOptions {
  /** Runs before `started` records; its failure is the item write failing. */
  readonly beforeStarted?: Effect.Effect<void, OniError>;
  /** Progress updates of a started exec go to the log too, as the recorder writes only those. */
  readonly logProgress?: boolean;
  /** Sees every progress update, recorded or not. */
  readonly onProgress?: (
    execId: ExecId,
    update: { readonly status?: CodeExecRecorder.CodeExecProgress },
  ) => Effect.Effect<void>;
  readonly callCount?: () => number;
}

const layerWith = (log: Queue.Queue<Recorded>, options: LayerOptions = {}) => {
  const started = new Set<ExecId>();
  return CodeModeExecLauncher.layer.pipe(
    Layer.provideMerge(HubExecControl.layer),
    Layer.provide(
      Layer.succeed(
        CodeExecRecorder.CodeExecRecorder,
        CodeExecRecorder.CodeExecRecorder.of({
          started: (input) =>
            (options.beforeStarted ?? Effect.void).pipe(
              Effect.andThen(Effect.sync(() => started.add(input.execId))),
              Effect.andThen(Queue.offer(log, ["started", input.execId, input.queued])),
              Effect.asVoid,
            ),
          progress: (execId, update) =>
            (options.onProgress?.(execId, update) ?? Effect.void).pipe(
              Effect.andThen(
                options.logProgress === true && started.has(execId)
                  ? Queue.offer(log, ["progress", execId, update.status, update.callCount])
                  : Effect.void,
              ),
              Effect.asVoid,
            ),
          ended: (execId, end) =>
            Queue.offer(log, ["ended", execId, end.status]).pipe(Effect.asVoid),
          forget: (execId) => Queue.offer(log, ["forget", execId]).pipe(Effect.asVoid),
        }),
      ),
    ),
    Layer.provide(
      Layer.mock(CodeModeRunner.CodeModeRunner)({
        extendDeadline: (execId, endAt) =>
          Queue.offer(log, ["extend", execId, endAt]).pipe(Effect.asVoid),
      }),
    ),
    Layer.provide(
      Layer.mock(CodeModeInterpreter.CodeModeInterpreter)({
        journal: (ctx) => ({ execId: ctx.execId, rows: [], text: "" }),
        calls: () => [],
        callCount: options.callCount ?? (() => 3),
      }),
    ),
    Layer.provide(
      Layer.mock(CodeModeSpills.CodeModeSpills)({
        admit: CodeModeSpills.admitReply,
        spill: () => Effect.succeed({ path: "/spills/x.json", bytes: 1, format: "json" as const }),
        writeText: () => Effect.succeed("/spills/x.txt"),
      }),
    ),
  );
};

/** An exec the test ends: `finish` succeeds it with `value`. A discard goes to `log`. */
const controlled = Effect.fnUntraced(function* (background: boolean, log?: Queue.Queue<Recorded>) {
  const cells = makeCells({ background, capabilities: new Set(["code-mode"]) });
  const ctx = testExecContext(cellReaders(cells));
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
      discard:
        log === undefined
          ? undefined
          : Queue.offer(log, ["discard", ctx.execId]).pipe(Effect.asVoid),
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

  it.effect("a foreground exec detaches at deadline − 30 s and wakes when done", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const exec = yield* controlled(false);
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
          ["extend", exec.ctx.execId, exec.input.arrivedAt + CodeModeRunner.BACKGROUND_WALL_MS],
          ["started", exec.ctx.execId, false],
        ]);
        yield* Deferred.succeed(exec.release, "late");
        assert.deepEqual(yield* Queue.take(log), ["ended", exec.ctx.execId, "completed"]);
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
          ["extend", exec.ctx.execId, exec.input.arrivedAt + CodeModeRunner.BACKGROUND_WALL_MS],
          ["started", exec.ctx.execId, false],
        ]);
        yield* Deferred.succeed(exec.release, "answered");
        assert.deepEqual(yield* Queue.take(log), ["ended", exec.ctx.execId, "completed"]);
      }).pipe(Effect.provide(layerWith(log)));
    }),
  );

  it.effect("a background exec answers running at once; archive records it cancelled", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const hub = yield* HubExecControl.HubExecControl;
        const exec = yield* controlled(true, log);
        const outcome = yield* launcher.run(exec.input);
        assert.deepEqual(outcome, {
          _tag: "Answered",
          envelope: { ok: true, execId: exec.ctx.execId, status: "running" },
        });
        assert.deepEqual(yield* Queue.take(log), ["started", exec.ctx.execId, false]);
        yield* hub.stopThread(exec.ctx.threadId, "archive");
        assert.deepEqual(yield* Queue.take(log), ["discard", exec.ctx.execId]);
        assert.deepEqual(yield* Queue.take(log), ["ended", exec.ctx.execId, "cancelled"]);
      }).pipe(Effect.provide(layerWith(log)));
    }),
  );

  it.effect(
    "a background launch interrupted before its item exists still gets item and watcher",
    () =>
      Effect.gen(function* () {
        const log = yield* Queue.unbounded<Recorded>();
        const entered = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const layer = layerWith(log, {
          beforeStarted: Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
          ),
        });
        yield* Effect.gen(function* () {
          const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
          const exec = yield* controlled(true);
          const call = yield* launcher.run(exec.input).pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          const interrupting = yield* Fiber.interrupt(call).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.join(interrupting);
          yield* Deferred.succeed(exec.release, "done");
          yield* launcher.idle;
          assert.deepEqual(yield* Queue.clear(log), [
            ["started", exec.ctx.execId, false],
            ["ended", exec.ctx.execId, "completed"],
          ]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([true, false])(
    "an exec whose item cannot be written is stopped, drops what it held, and its call fails (background: %s)",
    (background) =>
      Effect.gen(function* () {
        const log = yield* Queue.unbounded<Recorded>();
        const layer = layerWith(log, {
          beforeStarted: Effect.fail(oniError("internal", "no item")),
        });
        yield* Effect.gen(function* () {
          const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
          const hub = yield* HubExecControl.HubExecControl;
          const exec = yield* controlled(background, log);
          const call = launcher.run(
            background
              ? exec.input
              : {
                  ...exec.input,
                  exec: hub
                    .detach(exec.ctx.execId, "input_request")
                    .pipe(Effect.andThen(Deferred.await(exec.release))),
                },
          );
          const exit = yield* call.pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
          assert.isFalse(yield* hub.hasActiveExec(exec.ctx.threadId));
          yield* launcher.idle;
          assert.deepEqual(
            (yield* Queue.clear(log)).filter((entry) => entry[0] !== "extend"),
            [["discard", exec.ctx.execId]],
          );
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("a request closed while its exec detaches leaves a background exec with its item", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const hub = yield* HubExecControl.HubExecControl;
        const exec = yield* controlled(false);
        const running = yield* Deferred.make<void>();
        const call = yield* launcher
          .run({
            ...exec.input,
            exec: Deferred.succeed(running, undefined).pipe(
              Effect.andThen(Deferred.await(exec.release)),
            ),
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(running);
        // The upstream adapter's detach flips the exec to background, then the request closes.
        const detaching = yield* hub
          .detach(exec.ctx.execId, "input_request")
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(call);
        yield* Fiber.join(detaching);
        assert.isTrue(yield* hub.hasActiveExec(exec.ctx.threadId));
        yield* Deferred.succeed(exec.release, "answered");
        yield* launcher.idle;
        assert.deepEqual(yield* Queue.clear(log), [
          ["extend", exec.ctx.execId, exec.input.arrivedAt + CodeModeRunner.BACKGROUND_WALL_MS],
          ["started", exec.ctx.execId, false],
          ["ended", exec.ctx.execId, "completed"],
        ]);
      }).pipe(Effect.provide(layerWith(log)));
    }),
  );

  it.effect("the item's call count refreshes with the calls made since", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      let calls = 0;
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const exec = yield* controlled(true);
        yield* launcher.run(exec.input);
        calls = 7;
        yield* TestClock.adjust(CodeExecRecorder.PROGRESS_REFRESH_MS);
        const progress = (yield* Queue.clear(log)).filter((entry) => entry[0] === "progress");
        assert.deepEqual(progress.at(-1), ["progress", exec.ctx.execId, undefined, 7]);
        yield* Deferred.succeed(exec.release, "done");
        yield* launcher.idle;
      }).pipe(Effect.provide(layerWith(log, { logProgress: true, callCount: () => calls })));
    }),
  );

  it.effect("a queued exec admitted before its item exists still shows running", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      const gate = yield* Deferred.make<void>();
      const entered = yield* Deferred.make<void>();
      const admissions = yield* Queue.unbounded<ExecId>();
      let gated = false;
      const layer = layerWith(log, {
        logProgress: true,
        onProgress: (execId, update) =>
          update.status === "running"
            ? Queue.offer(admissions, execId).pipe(Effect.asVoid)
            : Effect.void,
        beforeStarted: Effect.suspend(() =>
          gated
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(gate)))
            : Effect.void,
        ),
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        // Four background execs fill the thread's background slots.
        const holders = [
          yield* controlled(true),
          yield* controlled(true),
          yield* controlled(true),
          yield* controlled(true),
        ];
        for (const holder of holders) yield* launcher.run(holder.input);
        gated = true;
        const queued = yield* controlled(true);
        const call = yield* launcher.run(queued.input).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        // A slot frees and admits the queued exec while its item is still being written.
        yield* Deferred.succeed(holders[0]!.release, "done");
        assert.strictEqual(yield* Queue.take(admissions), queued.ctx.execId);
        yield* Deferred.succeed(gate, undefined);
        assert.deepEqual(yield* Fiber.join(call), {
          _tag: "Answered",
          envelope: { ok: true, execId: queued.ctx.execId, status: "queued" },
        });
        const entries = (yield* Queue.clear(log)).filter(
          (entry) =>
            entry[1] === queued.ctx.execId && !(entry[0] === "progress" && entry[2] === undefined),
        );
        assert.deepEqual(entries, [
          ["started", queued.ctx.execId, true],
          ["progress", queued.ctx.execId, "running", 3],
        ]);
        for (const exec of [...holders.slice(1), queued]) {
          yield* Deferred.succeed(exec.release, "done");
        }
        yield* launcher.idle;
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a background exec that asks the user before its item exists shows waiting", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      const gate = yield* Deferred.make<void>();
      const asked = yield* Deferred.make<void>();
      const layer = layerWith(log, {
        logProgress: true,
        onProgress: (_execId, update) =>
          update.status === "waiting" ? Deferred.succeed(asked, undefined) : Effect.void,
        beforeStarted: Deferred.await(gate),
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const hub = yield* HubExecControl.HubExecControl;
        const exec = yield* controlled(true);
        const call = yield* launcher
          .run({
            ...exec.input,
            exec: hub.waitingOnUser(exec.ctx.execId, Deferred.await(exec.release)),
          })
          .pipe(Effect.forkChild);
        // The question opens while the item is still being written, so its update finds none.
        yield* Deferred.await(asked);
        yield* Deferred.succeed(gate, undefined);
        assert.deepEqual(yield* Fiber.join(call), {
          _tag: "Answered",
          envelope: { ok: true, execId: exec.ctx.execId, status: "running" },
        });
        const shown = (yield* Queue.clear(log)).filter(
          (entry) => !(entry[0] === "progress" && entry[2] === undefined),
        );
        assert.deepEqual(shown, [
          ["started", exec.ctx.execId, false],
          ["progress", exec.ctx.execId, "waiting", 3],
        ]);
        yield* Deferred.succeed(exec.release, "answered");
        yield* launcher.idle;
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the watcher forgets an exec a thread Stop ended", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const hub = yield* HubExecControl.HubExecControl;
        const exec = yield* controlled(true, log);
        yield* launcher.run(exec.input);
        yield* hub.stopThread(exec.ctx.threadId, "stop");
        yield* launcher.idle;
        assert.deepEqual(yield* Queue.clear(log), [
          ["started", exec.ctx.execId, false],
          ["discard", exec.ctx.execId],
          ["forget", exec.ctx.execId],
        ]);
      }).pipe(Effect.provide(layerWith(log)));
    }),
  );

  it.effect("a request closed on a foreground exec stops it and drops what it held", () =>
    Effect.gen(function* () {
      const log = yield* Queue.unbounded<Recorded>();
      yield* Effect.gen(function* () {
        const launcher = yield* CodeModeExecLauncher.CodeModeExecLauncher;
        const hub = yield* HubExecControl.HubExecControl;
        const exec = yield* controlled(false, log);
        const running = yield* Deferred.make<void>();
        const call = yield* launcher
          .run({
            ...exec.input,
            exec: Deferred.succeed(running, undefined).pipe(
              Effect.andThen(Deferred.await(exec.release)),
            ),
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(running);
        yield* Fiber.interrupt(call);
        assert.isFalse(yield* hub.hasActiveExec(exec.ctx.threadId));
        assert.deepEqual(yield* Queue.clear(log), [["discard", exec.ctx.execId]]);

        // Closed once the exec ended: its reply is still built and its result recorded.
        const ended = yield* controlled(false, log);
        const replying = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<void>();
        const replied = yield* Deferred.make<void>();
        const late = yield* launcher
          .run({
            ...ended.input,
            reply: (exit: Exit.Exit<string, OniError>) =>
              Deferred.succeed(replying, undefined).pipe(
                Effect.andThen(Deferred.await(gate)),
                Effect.andThen(ended.input.reply(exit)),
                Effect.tap(() => Deferred.succeed(replied, undefined)),
              ),
          })
          .pipe(Effect.forkChild);
        yield* Deferred.succeed(ended.release, "done");
        yield* Deferred.await(replying);
        const closing = yield* Fiber.interrupt(late).pipe(Effect.forkChild);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(closing);
        assert.isTrue(yield* Deferred.isDone(replied));
        assert.strictEqual(
          (yield* hub.wait(ended.ctx.threadId, ended.ctx.execId, 0)).status,
          "completed",
        );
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
