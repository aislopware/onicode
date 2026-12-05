import { oniError, type OniError } from "@onicode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";

import type { ExecContext } from "./CodeModeContext.ts";
import * as CodeModeInterpreter from "./CodeModeInterpreter.ts";
import {
  CODE_MODE_VM_LIMITS,
  CodeModeVmRunner,
  type VmOutcome,
  type VmRunInput,
} from "./CodeModeVmRunner.ts";

/** MiB permits: each exec is charged its heap cap, so at most four run at once. */
const MEMORY_POOL_MIB = 1_024;
const EXEC_PERMITS = CODE_MODE_VM_LIMITS.heapBytes / (1024 * 1024);
const MEMORY_QUEUE_MS = 30_000;
/** A foreground exec's VM deadline, from its admission. */
export const VM_WALL_MS = 60 * 60 * 1000;
/** A background exec's deadline, from its arrival. */
export const BACKGROUND_WALL_MS = 6 * 60 * 60 * 1000;

export interface ExecInput {
  readonly ctx: ExecContext;
  readonly source: string;
  readonly hardEndAt: number;
  /** 3b: `source` is a module; see `VmRunInput`. */
  readonly state?: Pick<VmRunInput, "modules" | "hydrated" | "onCapture"> | undefined;
}

export class CodeModeWorkers extends Context.Service<
  CodeModeWorkers,
  {
    /** The only place that admits, compiles and runs; the permits return when the scope closes. */
    readonly exec: (input: ExecInput) => Effect.Effect<VmOutcome, OniError, Scope.Scope>;
  }
>()("onicode/codeMode/CodeModeWorkers") {}

const make = Effect.gen(function* () {
  const runner = yield* CodeModeVmRunner;
  const interpreter = yield* CodeModeInterpreter.CodeModeInterpreter;
  const pool = Semaphore.makeUnsafe(MEMORY_POOL_MIB);

  // A foreground exec waits 30 s for memory; a background one, already admitted to the
  // background half, waits within its deadline.
  const admit = Effect.fnUntraced(function* (hardEndAt: number, background: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const wait = Math.max(
      0,
      background ? hardEndAt - now : Math.min(MEMORY_QUEUE_MS, hardEndAt - now),
    );
    const admitted = yield* Effect.uninterruptibleMask((restore) =>
      restore(Semaphore.take(pool, EXEC_PERMITS).pipe(Effect.timeoutOption(wait))).pipe(
        Effect.tap((taken) =>
          Option.isSome(taken)
            ? Effect.addFinalizer(() => Semaphore.release(pool, EXEC_PERMITS))
            : Effect.void,
        ),
      ),
    );
    if (Option.isNone(admitted)) {
      return yield* oniError("unavailable", "Too many scripts are running; try again shortly.", {
        reason: "memory_queue_timeout",
        tool: "run_code",
      });
    }
  });

  const exec = Effect.fn("CodeMode.exec")(function* (input: ExecInput) {
    const background = input.ctx.isBackground();
    yield* admit(input.hardEndAt, background);
    const now = yield* Clock.currentTimeMillis;
    return yield* runner.run({
      execId: input.ctx.execId,
      source: input.source,
      limits: {
        ...CODE_MODE_VM_LIMITS,
        endAt: background ? input.hardEndAt : Math.min(now + VM_WALL_MS, input.hardEndAt),
      },
      gate: (message) => interpreter.gate(input.ctx, message),
      lineMap: input.ctx.manifest.lineMap,
      ...input.state,
    });
  });

  return CodeModeWorkers.of({ exec });
});

export const layer = Layer.effect(CodeModeWorkers, make);
