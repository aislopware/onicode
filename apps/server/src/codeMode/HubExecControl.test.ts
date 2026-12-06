import { assert, describe, it } from "@effect/vitest";
import { ExecId, OniError, RunId, ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";

import type { McpCapability } from "../mcp/McpInvocationContext.ts";
import { cellReaders, type ExecCells, makeCells } from "./CodeModeContext.ts";
import { testExecContext } from "./codeModeTestkit.ts";
import * as HubExecControl from "./HubExecControl.ts";
import * as ExecOpRuns from "./ops/execOpRuns.ts";

const isOniError = Schema.is(OniError);
const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const runOne = RunId.make("run-1");
const runTwo = RunId.make("run-2");
const CODE_MODE: ReadonlySet<McpCapability> = new Set(["code-mode", "preview", "device"]);

/** A hub of its own; the caller closes `scope`. */
const setup = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(HubExecControl.layer, scope);
  return { hub: Context.get(context, HubExecControl.HubExecControl), scope };
});

let counter = 0;

interface Launched {
  readonly execId: ExecId;
  readonly cells: ExecCells;
  readonly join: Effect.Effect<string, OniError>;
  /** Ends the exec with "done". */
  readonly finish: Effect.Effect<void>;
  readonly admitted: Deferred.Deferred<void>;
  /** Completes once the exec's questions before its VM are answered. */
  readonly vmStarted: Deferred.Deferred<void>;
}

const launch = Effect.fnUntraced(function* (
  hub: HubExecControl.HubExecControl["Service"],
  options: {
    readonly background?: boolean;
    readonly threadId?: ThreadId;
    readonly runId?: RunId;
    readonly scheduledTaskId?: string;
    readonly onWaiting?: (waiting: boolean) => Effect.Effect<void>;
    /** A question the exec waits on before its VM starts, as a tier-2 script card. */
    readonly askFirst?: Deferred.Deferred<void>;
  } = {},
) {
  counter += 1;
  const execId = ExecId.make(`exec-${counter}`);
  const cells = makeCells({ background: options.background === true, capabilities: CODE_MODE });
  const release = yield* Deferred.make<void>();
  const admitted = yield* Deferred.make<void>();
  const vmStarted = yield* Deferred.make<void>();
  const join = yield* hub.launch(
    {
      execId,
      threadId: options.threadId ?? threadA,
      runId: options.runId ?? runOne,
      cells,
      scheduledTaskId: options.scheduledTaskId,
      journal: () => ({ execId, rows: [], text: `journal of ${execId}` }),
      onAdmitted: Deferred.succeed(admitted, undefined).pipe(Effect.asVoid),
      threadClosed: Effect.undefined,
      onWaiting: options.onWaiting,
    },
    (options.askFirst === undefined
      ? Effect.void
      : hub.askBeforeVm(execId, Deferred.await(options.askFirst))
    ).pipe(
      Effect.andThen(Deferred.succeed(vmStarted, undefined)),
      Effect.andThen(Deferred.await(release)),
      Effect.as("done"),
    ),
  );
  return {
    execId,
    cells,
    join,
    finish: Deferred.succeed(release, undefined).pipe(Effect.asVoid),
    admitted,
    vmStarted,
  } satisfies Launched;
});

const errorOf = <A>(exit: Exit.Exit<A, unknown>) => {
  assert.isTrue(Exit.isFailure(exit), "expected a failure");
  const reason = Exit.isFailure(exit)
    ? exit.cause.reasons.find((candidate) => candidate._tag === "Fail")
    : undefined;
  const error = reason?._tag === "Fail" ? reason.error : undefined;
  assert.isTrue(isOniError(error), "expected an OniError");
  return error as OniError;
};

const stoppedCause = (exit: Exit.Exit<unknown, unknown>) => {
  const error = errorOf(exit);
  assert.strictEqual(error.reason, "stopped");
  return (error.data as { readonly cause: string }).cause;
};

describe("HubExecControl", () => {
  it.effect(
    "background memory: a third exec queues past 512 permits and starts when one ends",
    () =>
      Effect.gen(function* () {
        const { hub, scope } = yield* setup;
        const first = yield* launch(hub, { background: true });
        const second = yield* launch(hub, { background: true, threadId: threadB });
        const third = yield* launch(hub, { background: true });
        assert.strictEqual(yield* hub.phase(first.execId), "running");
        assert.strictEqual(yield* hub.phase(second.execId), "running");
        assert.strictEqual(yield* hub.phase(third.execId), "queued");
        assert.strictEqual((yield* hub.status(threadA, third.execId)).status, "queued");
        // A foreground exec is never held by the background half.
        const foreground = yield* launch(hub);
        assert.strictEqual(yield* hub.phase(foreground.execId), "running");
        yield* first.finish;
        assert.strictEqual(yield* first.join, "done");
        yield* Deferred.await(third.admitted);
        assert.strictEqual(yield* hub.phase(third.execId), "running");
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect(
    "a deadline detach is admitted past the background half; queued execs wait for it",
    () =>
      Effect.gen(function* () {
        const { hub, scope } = yield* setup;
        const first = yield* launch(hub, { background: true });
        const second = yield* launch(hub, { background: true });
        const foreground = yield* launch(hub);
        const detaching = yield* hub.detach(foreground.execId, "deadline").pipe(Effect.forkChild);
        yield* hub.detachRequested(foreground.execId);
        assert.isTrue(foreground.cells.background.value);
        assert.isFalse(yield* hub.hasForegroundExec(threadA));
        // The caller resumes only once the run_code entry recorded the item.
        assert.isUndefined(detaching.pollUnsafe());
        yield* hub.completeDetach(foreground.execId);
        yield* Fiber.join(detaching);
        const queued = yield* launch(hub, { background: true, threadId: threadB });
        yield* first.finish;
        yield* first.join;
        // 768 → 512 held: still no room for another 256.
        assert.strictEqual(yield* hub.phase(queued.execId), "queued");
        yield* second.finish;
        yield* second.join;
        yield* Deferred.await(queued.admitted);
        assert.strictEqual(yield* hub.phase(queued.execId), "running");
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect(
    "a deadline detach still waiting on a card before its VM holds no memory until it is answered",
    () =>
      Effect.gen(function* () {
        const { hub, scope } = yield* setup;
        const detachOnDeadline = (exec: Launched) =>
          Effect.gen(function* () {
            const detaching = yield* hub.detach(exec.execId, "deadline").pipe(Effect.forkChild);
            yield* hub.detachRequested(exec.execId);
            yield* hub.completeDetach(exec.execId);
            yield* Fiber.join(detaching);
          });
        const answers = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const shown = yield* Queue.unbounded<boolean>();
        const onWaiting = (waiting: boolean) => Queue.offer(shown, waiting).pipe(Effect.asVoid);
        const carded = [
          yield* launch(hub, { askFirst: answers[0]!, onWaiting }),
          yield* launch(hub, { askFirst: answers[1]!, onWaiting }),
        ];
        // Both cards are up before the watchdog's detach.
        assert.deepEqual([yield* Queue.take(shown), yield* Queue.take(shown)], [true, true]);
        for (const exec of carded) yield* detachOnDeadline(exec);
        // Two unanswered cards leave the whole background half to other scripts.
        const first = yield* launch(hub, { background: true, threadId: threadB });
        const second = yield* launch(hub, { background: true, threadId: threadB });
        assert.strictEqual(yield* hub.phase(first.execId), "running");
        assert.strictEqual(yield* hub.phase(second.execId), "running");
        // An answered card's VM runs and holds its memory, past the half like any deadline detach.
        yield* Deferred.succeed(answers[0]!, undefined);
        yield* Deferred.await(carded[0]!.vmStarted);
        yield* first.finish;
        yield* first.join;
        const queued = yield* launch(hub, { background: true, threadId: threadB });
        assert.strictEqual(yield* hub.phase(queued.execId), "queued");
        yield* carded[0]!.finish;
        yield* carded[0]!.join;
        yield* Deferred.await(queued.admitted);
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect("canon 50 R1: an input-request detach fails background_full while 512 are held", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const first = yield* launch(hub, { background: true });
      const second = yield* launch(hub, { background: true });
      const foreground = yield* launch(hub);
      const refused = errorOf(
        yield* hub.detach(foreground.execId, "input_request").pipe(Effect.exit),
      );
      assert.strictEqual(refused.code, "unavailable");
      assert.strictEqual(refused.reason, "background_full");
      assert.isFalse(foreground.cells.background.value);
      assert.isTrue(yield* hub.hasForegroundExec(threadA));
      // It took no permits: one ending leaves room for exactly one more.
      yield* first.finish;
      yield* first.join;
      const fiber = yield* hub.detach(foreground.execId, "input_request").pipe(Effect.forkChild);
      yield* hub.detachRequested(foreground.execId);
      yield* hub.completeDetach(foreground.execId);
      yield* Fiber.join(fiber);
      assert.isTrue(foreground.cells.background.value);
      const queued = yield* launch(hub, { background: true });
      assert.strictEqual(yield* hub.phase(queued.execId), "queued");
      yield* second.finish;
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("detach on a background or ended exec returns at once", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const background = yield* launch(hub, { background: true });
      yield* hub.detach(background.execId, "deadline");
      yield* hub.detach(background.execId, "input_request");
      const foreground = yield* launch(hub);
      yield* foreground.finish;
      yield* foreground.join;
      yield* hub.detach(foreground.execId, "deadline");
      assert.isFalse(foreground.cells.background.value);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("one live background exec per scheduled task", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const first = yield* launch(hub, { background: true, scheduledTaskId: "task-1" });
      const conflict = errorOf(
        yield* launch(hub, { background: true, scheduledTaskId: "task-1" }).pipe(Effect.exit),
      );
      assert.strictEqual(conflict.code, "conflict");
      assert.strictEqual(conflict.reason, "scheduled_exec_running");
      assert.deepEqual(conflict.data, { execId: first.execId });
      // A foreground run of the task, or another task, is not the same key.
      yield* launch(hub, { scheduledTaskId: "task-1" });
      yield* launch(hub, { background: true, scheduledTaskId: "task-2" });
      yield* hub.stopScheduled("task-1");
      assert.strictEqual(stoppedCause(yield* first.join.pipe(Effect.exit)), "scheduled");
      assert.strictEqual((yield* hub.status(threadA, first.execId)).status, "cancelled");
      yield* launch(hub, { background: true, scheduledTaskId: "task-1" });
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("Send now stops only the foreground exec; thread Stop stops all", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const background = yield* launch(hub, { background: true });
      const queued = [
        yield* launch(hub, { background: true }),
        yield* launch(hub, { background: true }),
      ];
      const foreground = yield* launch(hub);
      const other = yield* launch(hub, { threadId: threadB });
      yield* hub.stopForeground(threadA, "steer_now");
      assert.strictEqual(stoppedCause(yield* foreground.join.pipe(Effect.exit)), "steer_now");
      assert.isFalse(yield* hub.hasForegroundExec(threadA));
      assert.isTrue(yield* hub.hasActiveExec(threadA));
      yield* hub.stopThread(threadA, "stop");
      assert.strictEqual(stoppedCause(yield* background.join.pipe(Effect.exit)), "stop");
      // A queued exec is removed too.
      assert.strictEqual(stoppedCause(yield* queued[1]!.join.pipe(Effect.exit)), "stop");
      assert.isFalse(yield* hub.hasActiveExec(threadA));
      assert.isTrue(yield* hub.hasActiveExec(threadB));
      yield* other.finish;
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("rollback stops only the execs its runs launched", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const earlier = yield* launch(hub, { background: true, runId: runOne });
      const later = yield* launch(hub, { runId: runTwo });
      yield* hub.stopRuns(threadA, new Set([runTwo]), "rollback");
      assert.strictEqual(stoppedCause(yield* later.join.pipe(Effect.exit)), "rollback");
      assert.strictEqual(yield* hub.phase(earlier.execId), "running");
      yield* earlier.finish;
      assert.strictEqual(yield* earlier.join, "done");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect(
    "credentials narrow capabilities, never widen them, and one without code-mode stops",
    () =>
      Effect.gen(function* () {
        const { hub, scope } = yield* setup;
        const exec = yield* launch(hub, { background: true });
        const elsewhere = yield* launch(hub, { background: true, threadId: threadB });
        yield* hub.narrow(threadA, new Set(["code-mode", "preview"]));
        yield* hub.narrow(threadA, CODE_MODE);
        assert.deepEqual([...exec.cells.capabilities.value], ["code-mode", "preview"]);
        yield* hub.narrow(threadA, new Set(["preview", "device"]));
        assert.strictEqual(stoppedCause(yield* exec.join.pipe(Effect.exit)), "code_mode_off");
        assert.deepEqual([...exec.cells.capabilities.value], ["preview"]);
        assert.strictEqual(yield* hub.phase(elsewhere.execId), "running");
        assert.deepEqual([...elsewhere.cells.capabilities.value], [...CODE_MODE]);
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect(
    "status and wait: another thread's id is not found; wait returns at settle or timeout; archive forgets",
    () =>
      Effect.gen(function* () {
        const { hub, scope } = yield* setup;
        const shown = yield* Queue.unbounded<boolean>();
        const exec = yield* launch(hub, {
          background: true,
          onWaiting: (waiting) => Queue.offer(shown, waiting).pipe(Effect.asVoid),
        });
        const missing = errorOf(yield* hub.status(threadB, exec.execId).pipe(Effect.exit));
        assert.strictEqual(missing.code, "not_found");
        assert.strictEqual(missing.reason, "exec_not_found");
        const timedOut = yield* hub.wait(threadA, exec.execId, 1_000).pipe(Effect.forkChild);
        yield* TestClock.adjust(1_000);
        assert.strictEqual((yield* Fiber.join(timedOut)).status, "running");
        // A question to the user shows the exec waiting until it is answered.
        const answer = yield* Deferred.make<void>();
        const asking = yield* hub
          .waitingOnUser(exec.execId, Deferred.await(answer))
          .pipe(Effect.forkChild);
        assert.isTrue(yield* Queue.take(shown));
        assert.strictEqual((yield* hub.status(threadA, exec.execId)).status, "waiting");
        yield* Deferred.succeed(answer, undefined);
        yield* Fiber.join(asking);
        assert.isFalse(yield* Queue.take(shown));
        assert.strictEqual((yield* hub.status(threadA, exec.execId)).status, "running");
        const waiting = yield* hub.wait(threadA, exec.execId, 120_000).pipe(Effect.forkChild);
        yield* exec.finish;
        yield* exec.join;
        yield* hub.recordResult(exec.execId, { ok: true, execId: exec.execId, text: "1" });
        const settled = yield* Fiber.join(waiting);
        assert.strictEqual(settled.status, "completed");
        assert.deepEqual(settled.result, { ok: true, execId: exec.execId, text: "1" });
        // An archived or deleted thread's ended execs are let go; another thread's are kept.
        yield* hub.stopThread(threadB, "delete");
        assert.strictEqual((yield* hub.status(threadA, exec.execId)).status, "completed");
        yield* hub.stopThread(threadA, "archive");
        const gone = errorOf(yield* hub.status(threadA, exec.execId).pipe(Effect.exit));
        assert.strictEqual(gone.reason, "exec_not_found");
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect("reading a tainted exec's result taints the reader; its status alone does not", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const runs = yield* ExecOpRuns.makeRuns.pipe(
        Effect.provideService(HubExecControl.HubExecControl, hub),
      );
      const reader = () => {
        const cells = makeCells({ background: false, capabilities: CODE_MODE });
        return {
          cells,
          ctx: testExecContext("return 1;", { ...cellReaders(cells), threadId: threadA }),
        };
      };
      const tainted = yield* launch(hub, { background: true });
      const clean = yield* launch(hub, { background: true });
      tainted.cells.tainted.value = true;

      const early = reader();
      yield* runs["oni.exec.status"](early.ctx, { execId: tainted.execId });
      assert.isFalse(early.cells.tainted.value);
      // A running exec may still read untrusted content, so only an ended one is ever clean.
      const taints = () =>
        Effect.all([
          hub.taintOf(threadA, tainted.execId),
          hub.taintOf(threadA, clean.execId),
          hub.taintOf(ThreadId.make("thread-b"), clean.execId),
          hub.taintOf(threadA, ExecId.make("exec-gone")),
        ]);
      assert.deepEqual(yield* taints(), ["tainted", "unknown", "unknown", "unknown"]);

      for (const exec of [tainted, clean]) {
        yield* exec.finish;
        yield* exec.join;
        yield* hub.recordResult(exec.execId, { ok: true, execId: exec.execId, text: "1" });
      }
      assert.deepEqual(yield* taints(), ["tainted", "clean", "unknown", "unknown"]);
      const read = [];
      for (const op of ["oni.exec.status", "oni.exec.wait", "oni.exec.stop"] as const) {
        for (const exec of [tainted, clean]) {
          const { cells, ctx } = reader();
          yield* runs[op](ctx, { execId: exec.execId });
          read.push(cells.tainted.value);
        }
      }
      assert.deepEqual(read, [true, false, true, false, true, false]);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("a stop that the exec's first step wakes ends it", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const execId = ExecId.make("exec-first-step");
      const begun = yield* Deferred.make<void>();
      // As a run_code request does: launch from a fiber of its own, the exec's first step wakes the stopper.
      yield* hub
        .launch(
          {
            execId,
            threadId: threadA,
            runId: runOne,
            cells: makeCells({ background: false, capabilities: CODE_MODE }),
            threadClosed: Effect.undefined,
          },
          Deferred.succeed(begun, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkDetach);
      yield* Deferred.await(begun);
      yield* hub.stop(execId, "stop");
      assert.strictEqual((yield* hub.status(threadA, execId)).status, "cancelled");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("a thread stop waits out a launch still reading its thread, then stops it", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const execId = ExecId.make("exec-reading-thread");
      const read = yield* Deferred.make<void>();
      // The launch read its thread open just before the archive committed.
      const launching = yield* hub
        .launch(
          {
            execId,
            threadId: threadA,
            runId: runOne,
            cells: makeCells({ background: false, capabilities: CODE_MODE }),
            threadClosed: Deferred.await(read).pipe(Effect.as(undefined)),
          },
          Effect.never,
        )
        .pipe(Effect.forkChild({ startImmediately: true }));
      const stopping = yield* hub
        .stopThread(threadA, "archive")
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(read, undefined);
      const join = yield* Fiber.join(launching);
      yield* Fiber.join(stopping);
      assert.isUndefined(yield* hub.phase(execId));
      assert.strictEqual(stoppedCause(yield* join.pipe(Effect.exit)), "archive");
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect(
    "a foreground exec that Stop or Send now ends leaves its journal; a background one none",
    () =>
      Effect.gen(function* () {
        const { hub, scope } = yield* setup;
        for (const cause of ["stop", "steer_now", "interrupted"] as const) {
          const foreground = yield* launch(hub);
          yield* hub.stop(foreground.execId, cause);
          assert.strictEqual(
            (yield* hub.journal(threadA))?.text,
            `journal of ${foreground.execId}`,
          );
          assert.isUndefined(yield* hub.journal(threadA));
        }
        yield* launch(hub, { background: true });
        yield* hub.stopThread(threadA, "stop");
        assert.isUndefined(yield* hub.journal(threadA));
        yield* Scope.close(scope, Exit.void);
      }),
  );

  it.effect("archive and delete forget the thread's ended execs", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      for (const cause of ["archive", "delete"] as const) {
        const done = yield* launch(hub, { background: true });
        yield* done.finish;
        yield* done.join;
        const running = yield* launch(hub, { background: true });
        const elsewhere = yield* launch(hub, { background: true, threadId: threadB });
        yield* elsewhere.finish;
        yield* elsewhere.join;
        yield* hub.stopThread(threadA, cause);
        for (const exec of [done, running]) {
          const missing = errorOf(yield* hub.status(threadA, exec.execId).pipe(Effect.exit));
          assert.strictEqual(missing.reason, "exec_not_found");
        }
        assert.strictEqual((yield* hub.status(threadB, elsewhere.execId)).status, "completed");
      }
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("server shutdown stops every exec with cause shutdown", () =>
    Effect.gen(function* () {
      const { hub, scope } = yield* setup;
      const background = yield* launch(hub, { background: true });
      const foreground = yield* launch(hub);
      yield* Scope.close(scope, Exit.void);
      assert.strictEqual(stoppedCause(yield* background.join.pipe(Effect.exit)), "shutdown");
      assert.strictEqual(stoppedCause(yield* foreground.join.pipe(Effect.exit)), "shutdown");
    }),
  );
});
