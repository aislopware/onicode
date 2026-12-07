import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import type { ExecContext } from "../CodeModeContext.ts";
import * as HubExecControl from "../HubExecControl.ts";
import * as ExecOpRuns from "./execOpRuns.ts";
import { EXEC_WAIT_MAX_MS, ExecWaitInput } from "./execOps.ts";
import { ExecCallsInput } from "./stateOps.ts";

const decodeWait = Schema.decodeSync(ExecWaitInput);
const decodeCalls = Schema.decodeSync(ExecCallsInput);

describe("oni.exec.wait", () => {
  it.effect("clamps a wait past the cap instead of rejecting it", () => {
    const waited: Array<number> = [];
    return Effect.gen(function* () {
      const runs = yield* ExecOpRuns.makeRuns;
      const ctx = { threadId: "thread-1", execId: "exec-2" } as unknown as ExecContext;
      const inputs = [600_000, 5_000, undefined].map((timeoutMs) =>
        decodeWait({ execId: "exec-1", timeoutMs }),
      );
      for (const input of inputs) yield* runs["oni.exec.wait"]!(ctx, input);
      expect(waited).toEqual([EXEC_WAIT_MAX_MS, 5_000, EXEC_WAIT_MAX_MS]);
    }).pipe(
      Effect.provide(
        Layer.mock(HubExecControl.HubExecControl)({
          wait: (_threadId, _execId, timeoutMs) => {
            waited.push(timeoutMs);
            return Effect.succeed({ status: "running" } as never);
          },
        }),
      ),
    );
  });

  it("oni.exec.calls takes a limit past the page size, which pages instead", () => {
    expect(decodeCalls({ execId: "exec-1", limit: 2_000 }).limit).toBe(2_000);
  });
});
