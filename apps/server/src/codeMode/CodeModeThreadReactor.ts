import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as HubExecControl from "./HubExecControl.ts";

/** A thread's scripts end with its stopped run, and when the thread is archived or deleted. */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const execs = yield* HubExecControl.HubExecControl;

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
        return cause === undefined
          ? Effect.void
          : execs.stopThread(event.threadId, cause).pipe(FiberSet.run(stopping), Effect.asVoid);
      }),
    );
  });
  return { start };
});
