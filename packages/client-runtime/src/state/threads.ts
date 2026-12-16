import type {
  EnvironmentId as EnvironmentIdType,
  ThreadId as ThreadIdType,
} from "@onicode/contracts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { Atom } from "effect/reactivity";

import { parseThreadKey, threadKey } from "./entities.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

/**
 * A value `paced` accepts, given the last value passed, waits `interval` and passes as the
 * newest value by then, so a burst reaches its readers once. Every other value passes at once.
 */
function latestEvery<A, E, R>(
  source: Stream.Stream<A, E, R>,
  interval: Duration.Input,
  paced: (value: A, previous: A | undefined) => boolean,
) {
  return Stream.unwrap(
    Effect.gen(function* () {
      const latest = yield* Stream.toQueue(source, { capacity: 1, strategy: "sliding" });
      let previous: A | undefined;
      return Stream.fromQueue(latest).pipe(
        Stream.mapEffect((value) =>
          (paced(value, previous)
            ? Effect.sleep(interval).pipe(
                Effect.andThen(Queue.poll(latest)),
                Effect.map(Option.getOrElse(() => value)),
              )
            : Effect.succeed(value)
          ).pipe(
            Effect.map((passed) => {
              previous = passed;
              return passed;
            }),
          ),
        ),
      );
    }),
  );
}

export function createEnvironmentThreadStateAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentThreads.EnvironmentThreads | R, E>,
  options?: {
    /**
     * How long a change of a live thread waits for the ones behind it before readers see it.
     * A working thread changes many times a second and every change re-renders its screen.
     * Opening, synchronizing and errors are never held.
     */
    readonly notifyInterval?: Duration.Input;
  },
) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return runtime
      .atom(
        Stream.unwrap(
          Effect.map(EnvironmentThreads.EnvironmentThreads, (threads) => {
            const changes = threads.changes(ref);
            return options?.notifyInterval === undefined
              ? changes
              : latestEvery(
                  changes,
                  options.notifyInterval,
                  // A catch-up lands as one change into "live", and a completed earlier-history
                  // load must reach readers at once instead of waiting behind the burst timer.
                  (state, previous) =>
                    state.status === "live" &&
                    previous?.status === "live" &&
                    (state.history === previous.history || state.history.loading),
                );
          }),
        ),
        { initialValue: EMPTY_ENVIRONMENT_THREAD_STATE },
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-state:${key}`));
  });

  return {
    stateAtom: (environmentId: EnvironmentIdType, threadId: ThreadIdType) =>
      family(threadKey({ environmentId, threadId })),
  };
}

export { threadErrorText } from "./environmentThreads.ts";
export * as EnvironmentThreads from "./environmentThreads.ts";
export * as ThreadCommandQueue from "./threadCommandQueue.ts";
export * as ThreadShellUpdates from "./threadShellUpdates.ts";
export * from "./archivedThreads.ts";
export * from "./checkpointDiff.ts";
export * as BoundedThreadSnapshotLoader from "./boundedThreadSnapshotHttp.ts";
export * as ThreadHistoryController from "./threadHistoryController.ts";
export type { ThreadHistoryLoadEarlierResult } from "./threadHistoryController.ts";
export * from "./threadHistoryAutoLoad.ts";
export * from "./threadHistoryMerge.ts";
export * from "./threadSnapshotHttp.ts";
export * from "./composerPathSearch.ts";
export * from "./threadCommands.ts";
export * from "./threadFeedback.ts";
export * from "./threadDetail.ts";
export * from "./threadFamilies.ts";
export * from "./olderSettledThreads.ts";
export * from "./threadShell.ts";
export * from "./threadState.ts";
export * from "./threadTagFilter.ts";
