import { ExecId, oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import type { OpRuns } from "../CodeModeRegistry.ts";
import * as HubExecControl from "../HubExecControl.ts";
import { EXEC_WAIT_MAX_MS, type ExecRefInput, type ExecWaitInput } from "./execOps.ts";

export const makeRuns = Effect.gen(function* () {
  const hub = yield* HubExecControl.HubExecControl;
  return {
    "oni.exec.status": (ctx, args) =>
      hub.status(ctx.threadId, ExecId.make((args as ExecRefInput).execId)),
    "oni.exec.wait": (ctx, args) => {
      const input = args as ExecWaitInput;
      return hub.wait(
        ctx.threadId,
        ExecId.make(input.execId),
        Math.min(input.timeoutMs ?? EXEC_WAIT_MAX_MS, EXEC_WAIT_MAX_MS),
      );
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
      return yield* hub.status(ctx.threadId, execId);
    }),
  } satisfies OpRuns;
});
