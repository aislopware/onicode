// Driver for BackgroundExec.oracle.test.ts: runs one history against the real HubExecControl and
// CodeModeExecLauncher, with the recorder logging and the runner, interpreter and spills mocked.
import { type ExecId, oniError, type OniError, type RunCodeEnvelope } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";

import * as CodeExecRecorder from "./CodeExecRecorder.ts";
import { cellReaders, type ExecCells, makeCells } from "./CodeModeContext.ts";
import * as CodeModeExecLauncher from "./CodeModeExecLauncher.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import { CodeModeRunner } from "./CodeModeRunner.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import { testExecContext, testThreadId } from "./codeModeTestkit.ts";
import * as HubExecControl from "./HubExecControl.ts";

export const SLOTS = [0, 1] as const;
export type Slot = (typeof SLOTS)[number];
/** Per-exec stops: the item's Stop, `oni.exec.stop`, a rollback, and losing code mode. */
export type ExecStop = "stop" | "exec_stop" | "rollback" | "code_mode_off";

export type Step =
  | { readonly op: "launch"; readonly slot: Slot; readonly background: boolean }
  | { readonly op: "finish"; readonly slot: Slot; readonly ok: boolean }
  | { readonly op: "stop"; readonly slot: Slot; readonly cause: ExecStop }
  | { readonly op: "thread"; readonly cause: "archive" | "delete" }
  | { readonly op: "interrupt" }
  | { readonly op: "detach"; readonly slot: Slot }
  | { readonly op: "restart" };

export interface History {
  readonly steps: ReadonlyArray<Step>;
}

/** What the `run_code` call answered: a background launch, the result, a detach, or no answer. */
export type Reply = "running" | "ok" | "failed" | "detached" | "interrupted";
export type ExecRecord = "started" | "completed" | "failed" | "cancelled";

export interface SlotOutcome {
  readonly reply: Reply | null;
  readonly records: ReadonlyArray<ExecRecord>;
}

export type Outcomes = Readonly<{ [slot in Slot]: SlotOutcome }>;

type Logged = readonly [ExecId, ExecRecord];

/** Hub and launcher over a recorder that logs `started` and `ended`, with the runner and interpreter mocked. */
const layerWith = (log: Array<Logged>) =>
  CodeModeExecLauncher.layer.pipe(
    Layer.provideMerge(HubExecControl.layer),
    Layer.provide(
      Layer.succeed(
        CodeExecRecorder.CodeExecRecorder,
        CodeExecRecorder.CodeExecRecorder.of({
          started: Effect.fn("test.started")((input) =>
            Effect.sync(() => {
              log.push([input.execId, "started"]);
            }),
          ),
          progress: Effect.fn("test.progress")(() => Effect.void),
          ended: Effect.fn("test.ended")((execId, end) =>
            Effect.sync(() => {
              log.push([execId, end.status]);
            }),
          ),
          forget: Effect.fn("test.forget")(() => Effect.void),
        }),
      ),
    ),
    Layer.provide(Layer.mock(CodeModeRunner)({ extendDeadline: () => Effect.void })),
    Layer.provide(
      Layer.mock(CodeModeInterpreter.CodeModeInterpreter)({
        journal: (ctx) => ({ execId: ctx.execId, rows: [], text: "" }),
        calls: () => [],
        callCount: () => 0,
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

interface LiveExec {
  readonly execId: ExecId;
  readonly cells: ExecCells;
  readonly release: Deferred.Deferred<string, OniError>;
  readonly reply:
    | Fiber.Fiber<CodeModeExecLauncher.LaunchOutcome<RunCodeEnvelope>, OniError>
    | undefined;
  answer: Reply | null;
}

const replyOf = (outcome: CodeModeExecLauncher.LaunchOutcome<RunCodeEnvelope>): Reply => {
  const envelope = outcome._tag === "Replied" ? outcome.reply : outcome.envelope;
  return envelope.detached === true
    ? "detached"
    : envelope.status === "running"
      ? "running"
      : envelope.ok
        ? "ok"
        : "failed";
};

const runHistory = Effect.fn("BackgroundExecOracle.runHistory")(function* (history: History) {
  const log: Array<Logged> = [];
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(layerWith(log), scope);
  const hub = Context.get(context, HubExecControl.HubExecControl);
  const launcher = Context.get(context, CodeModeExecLauncher.CodeModeExecLauncher);
  const execs = new Map<Slot, LiveExec>();
  const settle = (exec: LiveExec) =>
    hub.wait(testThreadId, exec.execId, Number.MAX_SAFE_INTEGER).pipe(Effect.ignore);

  const launch = Effect.fnUntraced(function* (slot: Slot, background: boolean) {
    const cells = makeCells({ background, capabilities: new Set(["code-mode"]) });
    const ctx = testExecContext(cellReaders(cells));
    const release = yield* Deferred.make<string, OniError>();
    const begun = yield* Deferred.make<void>();
    const input: CodeModeExecLauncher.LaunchExecInput<string, RunCodeEnvelope> = {
      ctx,
      cells,
      code: "return 1;",
      arrivedAt: 0,
      foregroundDeadline: Number.MAX_SAFE_INTEGER,
      threadClosed: Effect.undefined,
      exec: Deferred.succeed(begun, undefined).pipe(Effect.andThen(Deferred.await(release))),
      reply: (exit) =>
        Effect.succeed(
          Exit.isSuccess(exit)
            ? { ok: true, execId: ctx.execId, text: exit.value }
            : { ok: false, execId: ctx.execId, error: oniError("internal", "failed") },
        ),
      envelopeOf: (envelope) => envelope,
    };
    if (background) {
      const outcome = yield* launcher.run(input);
      execs.set(slot, {
        execId: ctx.execId,
        cells,
        release,
        reply: undefined,
        answer: replyOf(outcome),
      });
    } else {
      const reply = yield* launcher.run(input).pipe(Effect.forkDetach);
      execs.set(slot, { execId: ctx.execId, cells, release, reply, answer: null });
    }
    yield* Deferred.await(begun);
  });

  const answer = Effect.fnUntraced(function* (exec: LiveExec) {
    if (exec.reply === undefined || exec.answer !== null) return;
    const exit = yield* Fiber.await(exec.reply);
    exec.answer = Exit.isSuccess(exit) ? replyOf(exit.value) : "interrupted";
  });
  // A foreground call returns once its exec ended or detached; collect it before the next step.
  const collectAnswers = Effect.fnUntraced(function* () {
    for (const exec of execs.values()) {
      const ended = (yield* hub.phase(exec.execId)) === undefined;
      if (ended || exec.cells.background.value) yield* answer(exec);
    }
  });

  const apply = Effect.fnUntraced(function* (step: Exclude<Step, { readonly op: "restart" }>) {
    if (step.op === "thread") return yield* hub.stopThread(testThreadId, step.cause);
    if (step.op === "interrupt") return yield* hub.stopForeground(testThreadId, "stop");
    const exec = execs.get(step.slot);
    if (step.op === "launch") {
      if (exec === undefined) yield* launch(step.slot, step.background);
      return;
    }
    if (exec === undefined) return;
    switch (step.op) {
      case "finish":
        yield* step.ok
          ? Deferred.succeed(exec.release, "done")
          : Deferred.fail(exec.release, oniError("internal", "script threw"));
        return yield* settle(exec);
      case "stop":
        return yield* hub.stop(exec.execId, step.cause);
      case "detach":
        return yield* hub.detach(exec.execId, "deadline").pipe(Effect.ignore);
    }
  });

  let restarted = false;
  for (const step of history.steps) {
    if (step.op === "restart") {
      for (const exec of execs.values()) {
        if (exec.reply !== undefined && exec.answer === null) yield* Fiber.interrupt(exec.reply);
      }
      yield* Scope.close(scope, Exit.void);
      restarted = true;
      break;
    }
    yield* apply(step);
    yield* collectAnswers();
  }

  if (!restarted) {
    for (const exec of execs.values()) {
      yield* Deferred.succeed(exec.release, "done");
      yield* settle(exec);
    }
  }
  for (const exec of execs.values()) yield* answer(exec);
  if (!restarted) {
    yield* launcher.idle;
    yield* Scope.close(scope, Exit.void);
  }

  const outcome = (slot: Slot): SlotOutcome => {
    const exec = execs.get(slot);
    if (exec === undefined) return { reply: null, records: [] };
    return {
      reply: exec.answer,
      records: log.filter(([execId]) => execId === exec.execId).map(([, record]) => record),
    };
  };
  return { 0: outcome(0), 1: outcome(1) } satisfies Outcomes;
}, Effect.provide(TestClock.layer()));

/** Runs one history to its end: every exec settled and every watcher done. */
export const runBackgroundExecHistory = (history: History): Promise<Outcomes> =>
  Effect.runPromise(runHistory(history));
