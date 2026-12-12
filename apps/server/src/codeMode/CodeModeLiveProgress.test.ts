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
    "emits first call immediately, throttles rapid calls with trailing flush, retargets, idles, and clears cleanly",
    () =>
      Effect.gen(function* () {
        const progress = yield* CodeModeLiveProgress.CodeModeLiveProgress;
        const received: LiveProgressPayload[] = [];
        const collector = yield* progress.stream(THREAD_ID).pipe(
          Stream.take(6),
          Stream.runForEach((item) => Effect.sync(() => void received.push(item))),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        // Call 1 emits immediately.
        yield* progress.report(THREAD_ID, makeProgress(1, "oni.pullRequests.read"));
        yield* Effect.yieldNow;
        expect(received.map((item) => item.seq)).toEqual([1]);

        // Calls 2 and 3 arrive within the 200ms throttle window; only trailing call 3 flushes.
        yield* progress.report(THREAD_ID, makeProgress(2, "oni.ci.logs"));
        yield* progress.report(THREAD_ID, makeProgress(3, "oni.memory.search"));
        yield* Effect.yieldNow;
        expect(received.map((item) => item.seq)).toEqual([1]);

        yield* TestClock.adjust(
          Duration.millis(CodeModeLiveProgress.CODE_MODE_PROGRESS_THROTTLE_MS),
        );
        yield* Effect.yieldNow;
        expect(received.map((item) => item.seq)).toEqual([1, 3]);

        // Idle grace transitions to phase: "idle" when no op runs for 400ms.
        yield* progress.scheduleIdle(THREAD_ID, EXEC_ID);
        yield* TestClock.adjust(
          Duration.millis(CodeModeLiveProgress.CODE_MODE_PROGRESS_IDLE_GRACE_MS),
        );
        yield* Effect.yieldNow;
        expect(received[2]?.phase).toBe("idle");

        // Waiting flip emits immediately and restores running + waiting: true.
        yield* progress.setWaiting(THREAD_ID, EXEC_ID, true);
        yield* Effect.yieldNow;
        expect(received[3]?.waiting).toBe(true);
        expect(received[3]?.phase).toBe("running");

        // Retarget on detach updates toolUseId immediately.
        yield* progress.retarget(THREAD_ID, EXEC_ID, `exec:${EXEC_ID}`);
        yield* Effect.yieldNow;
        expect(received[4]?.toolUseId).toBe(`exec:${EXEC_ID}`);

        // Clear emits terminal phase: "cleared" and removes active snapshot.
        yield* progress.clear(THREAD_ID, EXEC_ID);
        yield* Fiber.join(collector);
        expect(received[5]?.phase).toBe("cleared");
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

  it.effect("preserves outstanding user waiting across sibling non-waiting gate reports", () =>
    Effect.gen(function* () {
      const progress = yield* CodeModeLiveProgress.CodeModeLiveProgress;
      yield* progress.report(THREAD_ID, makeProgress(1, "mcp.linear.elicit"));
      yield* progress.setWaiting(THREAD_ID, EXEC_ID, true);

      // A concurrent non-waiting gate call must not erase userWaiting while the prompt is open.
      yield* progress.report(THREAD_ID, makeProgress(2, "oni.memory.search"));
      const duringPrompt = yield* progress.snapshot(THREAD_ID);
      expect(duringPrompt[0]?.waiting).toBe(true);
      expect(duringPrompt[0]?.action.op).toBe("oni.memory.search");

      yield* progress.setWaiting(THREAD_ID, EXEC_ID, false);
      const afterPrompt = yield* progress.snapshot(THREAD_ID);
      expect(afterPrompt[0]?.waiting).toBeUndefined();
    }).pipe(Effect.provide(CodeModeLiveProgress.layer)),
  );

  it.effect("transitions op-level waiting ops to idle after scheduleIdle grace window", () =>
    Effect.gen(function* () {
      const progress = yield* CodeModeLiveProgress.CodeModeLiveProgress;
      yield* progress.report(THREAD_ID, makeProgress(1, "oni.threads.wait", { waiting: true }));
      expect((yield* progress.snapshot(THREAD_ID))[0]?.waiting).toBe(true);

      // Op completes and inFlight hits 0 -> scheduleIdle clears opWaiting and idles after grace.
      yield* progress.scheduleIdle(THREAD_ID, EXEC_ID);
      yield* TestClock.adjust(
        Duration.millis(CodeModeLiveProgress.CODE_MODE_PROGRESS_IDLE_GRACE_MS),
      );
      yield* Effect.yieldNow;

      const afterIdle = yield* progress.snapshot(THREAD_ID);
      expect(afterIdle[0]?.phase).toBe("idle");
      expect(afterIdle[0]?.waiting).toBeUndefined();
    }).pipe(Effect.provide(CodeModeLiveProgress.layer)),
  );
});
