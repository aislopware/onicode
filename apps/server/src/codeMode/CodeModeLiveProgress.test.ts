import { describe, expect, it } from "@effect/vitest";
import {
  type CodeModeLiveProgress as LiveProgressPayload,
  ExecId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as CodeModeLiveProgress from "./CodeModeLiveProgress.ts";

const THREAD_ID = ThreadId.make("thread-live-progress");
const RUN_ID = RunId.make("run-live-progress");
const EXEC_ID = ExecId.make("exec-live-1");

const makeProgress = (
  seq: number,
  op: string,
  extra?: Partial<LiveProgressPayload>,
): LiveProgressPayload => ({
  execId: EXEC_ID,
  runId: RUN_ID,
  toolUseId: "toolu_123",
  seq,
  action: { kind: "oni_op", op, tool: "pull_request_read" },
  phase: "running",
  ...extra,
});

describe("CodeModeLiveProgress", () => {
  it.effect(
    "emits first call immediately, throttles rapid calls with trailing flush, and clears cleanly",
    () =>
      Effect.gen(function* () {
        const progress = yield* CodeModeLiveProgress.CodeModeLiveProgress;
        const received: LiveProgressPayload[] = [];
        const collector = yield* progress.stream(THREAD_ID).pipe(
          Stream.take(4),
          Stream.runForEach((item) => Effect.sync(() => void received.push(item))),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        // Call 1 emits immediately.
        yield* progress.report(THREAD_ID, makeProgress(1, "oni.pullRequests.read"));
        yield* Effect.yieldNow;
        expect(received.map((item) => item.seq)).toEqual([1]);

        // Calls 2 and 3 arrive within the 200ms throttle window; only trailing call 3 should flush.
        yield* progress.report(THREAD_ID, makeProgress(2, "oni.ci.logs"));
        yield* progress.report(THREAD_ID, makeProgress(3, "oni.memory.search"));
        yield* Effect.yieldNow;
        expect(received.map((item) => item.seq)).toEqual([1]);

        yield* TestClock.adjust(
          Duration.millis(CodeModeLiveProgress.CODE_MODE_PROGRESS_THROTTLE_MS),
        );
        yield* Effect.yieldNow;
        expect(received.map((item) => item.seq)).toEqual([1, 3]);

        // Waiting flip emits immediately without waiting for throttle window.
        yield* progress.setWaiting(THREAD_ID, EXEC_ID, true);
        yield* Effect.yieldNow;
        expect(received).toHaveLength(3);
        expect(received[2]?.waiting).toBe(true);

        // Clear emits terminal phase: "cleared" and removes active snapshot.
        yield* progress.clear(THREAD_ID, EXEC_ID);
        yield* Fiber.join(collector);
        expect(received[3]?.phase).toBe("cleared");
        expect(yield* progress.snapshot(THREAD_ID)).toEqual([]);
      }).pipe(Effect.provide(CodeModeLiveProgress.layer)),
  );

  it.effect("replays active progress snapshot immediately to late subscribers", () =>
    Effect.gen(function* () {
      const progress = yield* CodeModeLiveProgress.CodeModeLiveProgress;
      yield* progress.report(THREAD_ID, makeProgress(1, "oni.ci.logs"));

      const items = yield* progress.stream(THREAD_ID).pipe(Stream.take(1), Stream.runCollect);
      const list = Array.from(items);
      expect(list).toHaveLength(1);
      expect(list[0]?.execId).toBe(EXEC_ID);
      expect(list[0]?.action.op).toBe("oni.ci.logs");
    }).pipe(Effect.provide(CodeModeLiveProgress.layer)),
  );
});
