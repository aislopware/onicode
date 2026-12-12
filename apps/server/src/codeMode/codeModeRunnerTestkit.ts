import { type ExecId, type OniError } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import { codeModeThreadDirs } from "./codeModePaths.ts";
import {
  CodeModeRunner,
  cutLog,
  deadlineError,
  type ExecInput,
  execEndAt,
  exitFailure,
  logBudget,
  type RunLog,
  type RunOutcome,
  withLog,
} from "./CodeModeRunner.ts";

/** One op call from a scripted run, answered by the interpreter: JSON, or bytes as a Uint8Array. */
export type ScriptedGate = (op: string, args?: unknown) => Effect.Effect<unknown, OniError>;

export interface ScriptedResult {
  readonly value?: unknown;
  /** Lines the script printed, in order. */
  readonly logs?: ReadonlyArray<string>;
  /** How the process ended. Anything but code 0 fails `worker_crashed`, as a real crash does. */
  readonly exit?: { readonly code: number | null; readonly signal: string | null };
}

/** A script as an Effect: its calls go through `gate`, it runs on the calling fiber's clock. */
export type RunnerScript = (
  gate: ScriptedGate,
  input: ExecInput,
) => Effect.Effect<ScriptedResult | void, OniError>;

export interface ScriptedRunnerOptions {
  /** The script to run for an exec, usually chosen by `input.source`. */
  readonly script: (input: ExecInput) => RunnerScript;
  readonly onExec?: (input: ExecInput) => void;
  /** An exec stopped before its script ended: interrupted, Stop, or its deadline. */
  readonly onStop?: (execId: ExecId, cause: "interrupted" | "deadline") => void;
  readonly onWarm?: () => void;
}

/**
 * The deterministic `CodeModeRunner` for tests: no process, the script an Effect under `TestClock`,
 * calls through the real interpreter's gate, and the runner's own deadline, log and failure shapes.
 * The log is never written to disk; its path is the one a real run would write.
 */
export const layerScripted = (options: ScriptedRunnerOptions) =>
  Layer.effect(
    CodeModeRunner,
    Effect.gen(function* () {
      const interpreter = yield* CodeModeInterpreter.CodeModeInterpreter;
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const deadlines = new Map<ExecId, { endAt: number }>();

      const exec = Effect.fn("CodeModeRunner.exec")(function* (input: ExecInput) {
        const { ctx } = input;
        options.onExec?.(input);
        const started = yield* Clock.currentTimeMillis;
        const cell = { endAt: execEndAt(input, started) };
        deadlines.set(ctx.execId, cell);
        const lines: Array<string> = [];
        const logPath = path.join(
          codeModeThreadDirs(config.stateDir, ctx.threadId).spills,
          `${ctx.execId}.log`,
        );
        const logOf = (used: number): RunLog => {
          const text = lines.map((line) => `${line}\n`).join("");
          const cut = cutLog({
            head: text,
            tail: text,
            total: text.length,
            lines: lines.length,
            budget: logBudget(used),
            path: logPath,
          });
          return { text: cut.text, path: logPath, cut: cut.cut };
        };
        let seq = 0;
        let stopped = false;
        const stop = (cause: "interrupted" | "deadline") =>
          Effect.sync(() => {
            if (stopped) return;
            stopped = true;
            options.onStop?.(ctx.execId, cause);
          });
        const gate: ScriptedGate = (op, args = {}) =>
          interpreter
            .gate(ctx, { execId: ctx.execId, seq: ++seq, op, args })
            .pipe(Effect.map((reply) => reply.value));

        const script = options
          .script(input)(gate, input)
          .pipe(
            Effect.tap((result) => Effect.sync(() => lines.push(...(result?.logs ?? [])))),
            Effect.mapError((error) => withLog(error, logOf(0))),
            Effect.flatMap((result) => {
              const exit = result?.exit ?? { code: 0, signal: null };
              if (exit.code !== 0) {
                const tail = lines
                  .map((line) => `${line}\n`)
                  .join("")
                  .slice(-2_000);
                return Effect.fail(withLog(exitFailure(exit, tail), logOf(0)));
              }
              return Clock.currentTimeMillis.pipe(
                Effect.map((ended): RunOutcome => ({
                  _tag: "Returned",
                  value: result?.value,
                  log: logOf(JSON.stringify(result?.value ?? null).length),
                  exit,
                  durationMs: ended - started,
                })),
              );
            }),
            Effect.onInterrupt(() => stop("interrupted")),
          );

        const deadline = Effect.gen(function* () {
          for (;;) {
            const now = yield* Clock.currentTimeMillis;
            if (now >= cell.endAt) break;
            yield* Effect.sleep(cell.endAt - now);
          }
          yield* stop("deadline");
          return yield* withLog(deadlineError(), logOf(0));
        });

        return yield* Effect.raceFirst(script, deadline).pipe(
          Effect.ensuring(Effect.sync(() => deadlines.delete(ctx.execId))),
        );
      });

      return CodeModeRunner.of({
        exec,
        extendDeadline: Effect.fn("CodeModeRunner.extendDeadline")(
          (execId: ExecId, endAt: number) =>
            Effect.sync(() => {
              const cell = deadlines.get(execId);
              if (cell !== undefined) cell.endAt = endAt;
            }),
        ),
        warm: Effect.sync(() => options.onWarm?.()),
      });
    }),
  );
