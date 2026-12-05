import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as HubExecControl from "./HubExecControl.ts";
import * as UpstreamMcpPool from "./upstream/UpstreamMcpPool.ts";

/**
 * A thread's scripts end with its stopped run, and when the thread is archived or deleted, which
 * also closes its connections to the user's MCP servers.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const execs = yield* HubExecControl.HubExecControl;
  const pool = yield* Effect.serviceOption(UpstreamMcpPool.UpstreamMcpPool);

  const start = Effect.fn("CodeModeThreadReactor.start")(function* () {
    // A stop waits for the script's worker to exit, which must not hold back the event stream.
    const stopping = yield* FiberSet.make<void>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        const cause =
          event.type === "thread.archived"
            ? "archive"
            : event.type === "thread.deleted"
              ? "delete"
              : event.type === "run.updated" && event.payload.status === "interrupted"
                ? "stop"
                : undefined;
        if (cause === undefined) return Effect.void;
        const stop = execs.stopThread(event.threadId, cause);
        return (
          cause === "stop" || Option.isNone(pool)
            ? stop
            : stop.pipe(Effect.andThen(pool.value.forgetThread(event.threadId)))
        ).pipe(FiberSet.run(stopping), Effect.asVoid);
      }),
    );
  });
  return { start };
});
