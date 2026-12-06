import { ExecId, type ExecStatus, oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import type { ExecContext } from "../CodeModeContext.ts";
import type { OpRuns } from "../CodeModeRegistry.ts";
import * as HubExecControl from "../HubExecControl.ts";
import { EXEC_WAIT_MAX_MS, type ExecRefInput, type ExecWaitInput } from "./execOps.ts";

export const makeRuns = Effect.gen(function* () {
  const hub = yield* HubExecControl.HubExecControl;
  /** Another exec's result carries what that exec read: unless it ended clean, it taints its reader. */
  const taintFrom = (ctx: ExecContext, execId: ExecId) => (status: ExecStatus) =>
    status.result === undefined
      ? Effect.void
      : hub.taintOf(ctx.threadId, execId).pipe(
          Effect.map((taint) => {
            if (taint !== "clean") ctx.markTainted();
          }),
        );
  return {
    "oni.exec.status": (ctx, args) => {
      const execId = ExecId.make((args as ExecRefInput).execId);
      return hub.status(ctx.threadId, execId).pipe(Effect.tap(taintFrom(ctx, execId)));
    },
    "oni.exec.wait": (ctx, args) => {
      const input = args as ExecWaitInput;
      const execId = ExecId.make(input.execId);
      return hub
        .wait(ctx.threadId, execId, input.timeoutMs ?? EXEC_WAIT_MAX_MS)
        .pipe(Effect.tap(taintFrom(ctx, execId)));
    },
    "oni.exec.stop": Effect.fnUntraced(function* (ctx, args) {
      const execId = ExecId.make((args as ExecRefInput).execId);
      if (execId === ctx.execId) {
        return yield* oniError(
          "invalid_arguments",
          "A script cannot stop itself; return instead.",
          {
            tool: "oni.exec.stop",
          },
        );
      }
      const status = yield* hub.status(ctx.threadId, execId);
      if (
        status.status === "queued" ||
        status.status === "running" ||
        status.status === "waiting"
      ) {
        yield* hub.stop(execId, "exec_stop");
      }
      return yield* hub.status(ctx.threadId, execId).pipe(Effect.tap(taintFrom(ctx, execId)));
    }),
  } satisfies OpRuns;
});
