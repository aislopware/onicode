import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderTurnId,
  ThreadId,
} from "@onicode/contracts";
import * as KeyedLock from "@onicode/shared/KeyedLock";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";

const driver = ProviderDriverKind.make("codex");
function event(
  index: number,
  text = `delta:${index}`,
  thread = "single-thread",
): ProviderAdapter.ProviderAdapterV2Event {
  const threadId = ThreadId.make(thread);
  const now = DateTime.makeUnsafe("2026-11-03T00:00:00Z");
  return {
    type: "message.updated",
    driver,
    message: {
      id: MessageId.make(`message:${index}`),
      threadId,
      runId: null,
      nodeId: null,
      createdBy: "agent",
      creationSource: "provider",
      role: "assistant",
      text,
      attachments: [],
      streaming: true,
      createdAt: now,
      updatedAt: now,
    },
  };
}
function snapshot(id: string, text: string, threadId = "single-thread") {
  const base = event(0, text);
  return base.type === "message.updated"
    ? {
        ...base,
        message: { ...base.message, id: MessageId.make(id), threadId: ThreadId.make(threadId) },
      }
    : base;
}
function plan(step: "running" | "completed" | "proposed"): ProviderAdapter.ProviderAdapterV2Event {
  const base = {
    id: PlanId.make("plan"),
    threadId: ThreadId.make("single-thread"),
    runId: null,
    nodeId: NodeId.make("node"),
    status: "active",
  } as const;
  return {
    type: "plan.updated",
    driver,
    plan:
      step === "proposed"
        ? { ...base, kind: "proposed_plan", markdown: "Build" }
        : { ...base, kind: "todo_list", steps: [{ id: "step", text: "Build", status: step }] },
  };
}
const control: ProviderAdapter.ProviderAdapterV2Event = {
  type: "background_work.updated",
  driver,
  providerTurnId: ProviderTurnId.make("turn"),
  pending: false,
};
const secondWrite: ProviderAdapter.ProviderAdapterV2Event = { ...control, pending: true };

const recordBatches = Effect.fn("test.recordProviderBatches")(function* (
  beforeCommit: Effect.Effect<void> = Effect.void,
  isViewed?: (threadId: string) => boolean,
) {
  const output = yield* Queue.unbounded<ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>>();
  let current: ProviderAdapter.ProviderAdapterV2Event[] = [];
  const coordinator = yield* ProviderCommitBatch.make(
    (work) =>
      Effect.gen(function* () {
        yield* beforeCommit;
        current = [];
        yield* work;
        if (current.length > 0) yield* Queue.offer(output, current);
      }),
    true,
    undefined,
    isViewed,
  );
  const process = (raw: ProviderAdapter.ProviderAdapterV2Event) =>
    raw.type === "background_work.updated"
      ? Queue.offer(output, [raw]).pipe(Effect.asVoid)
      : Effect.sync(() => {
          current.push(raw);
        });
  return { ...coordinator, process, output };
});

it.effect("publishes preceding snapshots before a control", () =>
  Effect.gen(function* () {
    const recorder = yield* recordBatches();
    const input = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const consumer = yield* recorder
      .consume(Stream.fromQueue(input), recorder.process, Effect.succeed(true))
      .pipe(Effect.forkScoped);
    yield* Queue.offer(input, event(1));
    assert.deepEqual(yield* Queue.take(recorder.output), [event(1)]);
    yield* Queue.offer(input, event(2));
    yield* Queue.offer(input, control);
    assert.deepEqual(yield* Queue.take(recorder.output), [event(2)]);
    assert.deepEqual(yield* Queue.take(recorder.output), [control]);
    yield* Fiber.join(consumer);
  }),
);

it.effect("commits each batch in its own trace, not the trace that built the coordinator", () =>
  Effect.gen(function* () {
    const owner = yield* Effect.makeSpan("owner");
    const traceIds = yield* Queue.unbounded<string>();
    const coordinator = yield* ProviderCommitBatch.make(
      (work) =>
        Effect.currentSpan.pipe(
          Effect.orDie,
          Effect.flatMap((span) => Queue.offer(traceIds, span.traceId)),
          Effect.andThen(work),
        ),
      true,
    ).pipe(Effect.withParentSpan(owner));
    const input = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const consumer = yield* coordinator
      .consume(Stream.fromQueue(input), () => Effect.void, Effect.succeed(true))
      .pipe(Effect.forkScoped);
    yield* Queue.offer(input, event(1));
    const first = yield* Queue.take(traceIds);
    yield* Queue.offer(input, event(2));
    const second = yield* Queue.take(traceIds);
    yield* Queue.offer(input, control);
    yield* Fiber.join(consumer);

    assert.notEqual(first, owner.traceId);
    assert.notEqual(second, owner.traceId);
    assert.notEqual(first, second);
  }),
);

it.effect("publishes isolated snapshots without advancing the clock", () =>
  Effect.gen(function* () {
    const recorder = yield* recordBatches();
    const input = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const pulled = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    yield* recorder
      .consume(
        Stream.fromQueue(input).pipe(Stream.tap((raw) => Queue.offer(pulled, raw))),
        recorder.process,
        Effect.succeed(false),
      )
      .pipe(Effect.forkScoped);
    for (const raw of [event(1), event(2)]) {
      yield* Queue.offer(input, raw);
      yield* Queue.take(pulled);
      yield* TestClock.adjust(0);
      const published = yield* Queue.poll(recorder.output);
      assert.equal(published._tag, "Some");
      if (published._tag === "Some") assert.deepEqual(published.value, [raw]);
    }
  }),
);

const recordCommits = Effect.fn("test.recordProviderCommits")(function* () {
  const log: Array<string> = [];
  let committing = false;
  const coordinator = yield* ProviderCommitBatch.make(
    (work) =>
      Effect.suspend(() => {
        committing = true;
        log.push("commit");
        return work;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            committing = false;
          }),
        ),
      ),
    true,
  );
  const process = (raw: ProviderAdapter.ProviderAdapterV2Event) =>
    Effect.sync(() => {
      const label = raw.type === "message.updated" ? raw.message.text : "control";
      log.push(committing ? `${label} in commit` : label);
    });
  const writes = (raw: ProviderAdapter.ProviderAdapterV2Event) =>
    Effect.succeed(raw.type === "message.updated" && !raw.message.text.startsWith("held"));
  return { ...coordinator, log, process, writes };
});

it.effect("runs a snapshot that does not batch in stream order, outside the shared commit", () =>
  Effect.gen(function* () {
    const recorder = yield* recordCommits();
    const asked: Array<string> = [];
    yield* recorder.consume(
      Stream.make(
        snapshot("a", "write:1"),
        snapshot("a", "held:2"),
        snapshot("a", "held:3"),
        snapshot("b", "write:4"),
        control,
        snapshot("a", "held:5"),
        snapshot("a", "write:6"),
      ),
      recorder.process,
      Effect.succeed(false),
      (raw) => {
        asked.push(raw.type);
        return recorder.writes(raw);
      },
    );
    assert.deepEqual(recorder.log, [
      "commit",
      "write:1 in commit",
      "held:2",
      "held:3",
      "commit",
      "write:4 in commit",
      "control",
      "held:5",
      "commit",
      "write:6 in commit",
    ]);
    // Only snapshots are asked; a control never batches.
    assert.deepEqual(new Set(asked), new Set(["message.updated"]));
  }),
);

it.effect("bounds transactions by count and bytes, including the final partial group", () =>
  Effect.gen(function* () {
    const workloads = [
      { events: Array.from({ length: 129 }, (_, index) => event(index)) },
      { events: [event(0), event(1, "x".repeat(1024 * 1024)), event(2)] },
      {
        events: [event(0, "x".repeat(600_000)), event(1, "y".repeat(600_000)), event(2)],
      },
    ];
    for (const { events } of workloads) {
      const recorder = yield* recordBatches();
      const pulled = yield* Deferred.make<void>();
      let arrivals = 0;
      const consumer = yield* recorder
        .consume(
          Stream.fromArray(events).pipe(
            Stream.tap(() =>
              ++arrivals === events.length ? Deferred.succeed(pulled, undefined) : Effect.void,
            ),
          ),
          recorder.process,
          Effect.succeed(false),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);
      yield* recorder.barrier(Effect.void);
      yield* Fiber.join(consumer);
      const batches = yield* Queue.takeAll(recorder.output);
      assert.isTrue(batches.every((batch) => batch.length <= 64));
      if (events.length === 129) assert.isTrue(batches.some((batch) => batch.length > 1));
      assert.isTrue(
        batches.every(
          (batch) =>
            batch.length === 1 ||
            batch.reduce((bytes, raw) => bytes + Buffer.byteLength(JSON.stringify(raw)), 0) <=
              1024 * 1024,
        ),
      );
      assert.deepEqual(batches.flat(), events);
    }
  }),
);

it.effect("keeps updates immediate and ordered when batching is disabled", () =>
  Effect.gen(function* () {
    const seen: ProviderAdapter.ProviderAdapterV2Event[] = [];
    const coordinator = yield* ProviderCommitBatch.make(() => Effect.die("must not batch"), false);
    yield* coordinator.consume(
      Stream.make(event(1), control, event(2)),
      (raw) =>
        Effect.sync(() => {
          seen.push(raw);
        }),
      Effect.succeed(false),
    );
    assert.deepEqual(seen, [event(1), control, event(2)]);
  }),
);

it.effect.each([
  { streams: 1, updates: 10 },
  { streams: 10, updates: 1 },
  { streams: 10, updates: 10 },
])(
  "shares bounded transactions across $streams streams with $updates updates each",
  ({ streams, updates }) =>
    Effect.gen(function* () {
      const coordinator = yield* recordBatches();
      const inputs = yield* Effect.forEach(Array.from({ length: streams }), () =>
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>(),
      );
      const pulled = yield* Deferred.make<void>();
      let arrivals = 0;
      const consumers = yield* Effect.forEach(inputs, (input) =>
        coordinator
          .consume(
            Stream.fromQueue(input).pipe(
              Stream.tap(() => {
                arrivals++;
                return arrivals === streams * updates
                  ? Deferred.succeed(pulled, undefined)
                  : Effect.void;
              }),
            ),
            coordinator.process,
            Effect.succeed(true),
          )
          .pipe(Effect.forkScoped({ startImmediately: true })),
      );
      for (let n = 0; n < updates; n++) {
        for (let stream = 0; stream < streams; stream++)
          yield* Queue.offer(inputs[stream]!, event(stream * updates + n));
      }
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);

      yield* coordinator.barrier(Effect.void);
      const batches: Array<ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>> = [];
      let count = 0;
      while (count < streams * updates) {
        const batch = yield* Queue.take(coordinator.output);
        batches.push(batch);
        count += batch.length;
      }
      assert.deepEqual(
        batches.map((batch) => batch.length),
        streams * updates > 64 ? [64, 36] : [10],
      );
      assert.equal(
        new Set(
          batches
            .flat()
            .flatMap((raw) => (raw.type === "message.updated" ? [raw.message.text] : [])),
        ).size,
        streams * updates,
      );
      for (const input of inputs) yield* Queue.offer(input, control);
      yield* Effect.forEach(consumers, Fiber.join);
    }),
);

it.effect("does not hold the shared worker while one consumer checks background work", () =>
  Effect.gen(function* () {
    const checking = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const coordinator = yield* ProviderCommitBatch.make((work) => work, true);
    const consumer = yield* coordinator
      .consume(
        Stream.make(control),
        () => Effect.void,
        Deferred.succeed(checking, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(true),
        ),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(checking);
    assert.equal(
      yield* coordinator.barrier(Effect.succeed("another run can commit")),
      "another run can commit",
    );
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(consumer);
  }),
);

it.effect.each(["job", "commit"] as const)(
  "isolates a %s failure at its transaction boundary",
  (mode) =>
    Effect.gen(function* () {
      const coordinator = yield* ProviderCommitBatch.make(
        (work) =>
          mode === "commit"
            ? work.pipe(
                Effect.andThen(
                  Effect.fail(new ProviderCommitBatch.CommitBatchError({ cause: "COMMIT failed" })),
                ),
              )
            : work,
        true,
      );
      const inputs = yield* Effect.forEach([0, 1], () =>
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>(),
      );
      const consumers = yield* Effect.forEach(inputs, (input, index) =>
        coordinator
          .consume(
            Stream.fromQueue(input),
            () => (mode === "job" && index === 1 ? Effect.fail("invalid update") : Effect.void),
            Effect.succeed(true),
          )
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
      );
      for (const input of inputs) yield* Queue.offer(input, event(0));
      yield* TestClock.adjust(0);
      yield* coordinator.barrier(Effect.void);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(consumers[1]!)));
      if (mode === "commit") assert.isTrue(Exit.isFailure(yield* Fiber.join(consumers[0]!)));
      else {
        assert.isUndefined(consumers[0]!.pollUnsafe());
        yield* Queue.offer(inputs[0]!, control);
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(consumers[0]!)));
      }
      assert.equal(yield* coordinator.barrier(Effect.succeed("recovered")), "recovered");
      assert.deepEqual(
        yield* coordinator.barrier(Effect.fail("original error")).pipe(Effect.exit),
        Exit.fail("original error"),
      );
    }),
);

it.effect("keeps a transaction failure when rolling back one failed snapshot", () =>
  Effect.gen(function* () {
    const transactionError = new ProviderCommitBatch.CommitBatchError({ cause: "ROLLBACK failed" });
    const coordinator = yield* ProviderCommitBatch.make(
      (work) => work.pipe(Effect.mapError(() => transactionError)),
      true,
    );
    const exit = yield* coordinator
      .consume(
        Stream.concat(Stream.make(event(1)), Stream.never),
        () => Effect.fail("invalid snapshot"),
        Effect.succeed(false),
      )
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) assert.strictEqual(Cause.squash(exit.cause), transactionError);
  }),
);

it.effect(
  "allows a command holding the thread lock to commit while a provider control waits for it",
  () =>
    Effect.gen(function* () {
      const coordinator = yield* ProviderCommitBatch.make((work) => work, true);
      const locks = yield* KeyedLock.make<ThreadId>();
      const threadId = ThreadId.make("locked-thread");
      const held = yield* Deferred.make<void>();
      const waiting = yield* Deferred.make<void>();
      const committed = yield* Deferred.make<void>();
      const command = yield* locks
        .withLock(
          threadId,
          Deferred.succeed(held, undefined).pipe(
            Effect.andThen(Deferred.await(waiting)),
            Effect.andThen(coordinator.barrier(Deferred.succeed(committed, undefined))),
          ),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(held);
      const consumer = yield* coordinator
        .consume(
          Stream.make(control),
          () =>
            Deferred.succeed(waiting, undefined).pipe(
              Effect.andThen(locks.withLock(threadId, Effect.void)),
            ),
          Effect.succeed(true),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(waiting);
      yield* TestClock.adjust(0);
      assert.isTrue(yield* Deferred.isDone(committed));
      yield* Fiber.join(command);
      yield* Fiber.join(consumer);
    }),
);

it.effect.each([false, true])(
  "batches work accumulated behind a busy writer with cancellation=%s",
  (cancel) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let first = true;
      const recorder = yield* recordBatches(
        Effect.gen(function* () {
          if (!first) return;
          first = false;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }),
      );
      const leading = yield* recorder
        .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      const pulled = yield* Deferred.make<void>();
      let arrivals = 0;
      const consumers = yield* Effect.forEach(Array.from({ length: 10 }), (_, index) =>
        recorder
          .consume(
            Stream.make(event(index)).pipe(
              Stream.tap(() =>
                ++arrivals === 10 ? Deferred.succeed(pulled, undefined) : Effect.void,
              ),
            ),
            recorder.process,
            Effect.succeed(false),
          )
          .pipe(Effect.forkScoped({ startImmediately: true })),
      );
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);
      if (cancel) yield* Fiber.interrupt(consumers[0]!);
      assert.equal(yield* Queue.size(recorder.output), 0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(leading);
      yield* Effect.forEach(consumers.slice(cancel ? 1 : 0), Fiber.join);
      assert.deepEqual(yield* Queue.takeAll(recorder.output), [
        [event(-1)],
        Array.from({ length: cancel ? 9 : 10 }, (_, index) => event(index + (cancel ? 1 : 0))),
      ]);
    }),
);

it.effect.each([
  "none",
  "writer",
  "snapshots",
  "earlier write",
  "interrupted earlier write",
] as const)(
  "runs another stream's control during a busy commit; splits slow backlogs only for a write waiting on the writer (%s)",
  (waitingOn) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let first = true;
      const recorder = yield* recordBatches(
        Effect.gen(function* () {
          if (!first) return;
          first = false;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }),
      );
      const leading = yield* recorder
        .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      yield* recorder.consume(Stream.make(control), recorder.process, Effect.succeed(true));
      assert.deepEqual(yield* Queue.takeAll(recorder.output), [[control]]);

      const pulled = yield* Deferred.make<void>();
      const backlog = [event(0), event(1), event(2)];
      const slow = yield* recorder
        .consume(
          Stream.fromArray(backlog).pipe(
            Stream.tap((raw) =>
              raw === backlog.at(-1) ? Deferred.succeed(pulled, undefined) : Effect.void,
            ),
          ),
          (raw) => recorder.process(raw).pipe(Effect.andThen(TestClock.adjust("100 millis"))),
          Effect.succeed(false),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);
      // An unrelated write stands in for one waiting on the writer the batch holds.
      const writerFree = yield* Deferred.make<void>();
      // A write with no snapshots of its own still waits on an earlier write that has some.
      const earlierWrite =
        waitingOn === "earlier write" || waitingOn === "interrupted earlier write"
          ? yield* recorder
              .barrier(Effect.void, ["single-thread", "other-thread"])
              .pipe(Effect.forkScoped({ startImmediately: true }))
          : undefined;
      const splits = waitingOn === "writer" || waitingOn === "interrupted earlier write";
      const write = yield* recorder
        .barrier(
          splits ? Deferred.await(writerFree) : Effect.void,
          waitingOn === "snapshots" ? ["single-thread"] : ["other-thread"],
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      if (waitingOn === "interrupted earlier write" && earlierWrite !== undefined)
        yield* Fiber.interrupt(earlierWrite);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(leading);
      yield* Fiber.join(slow);
      yield* Deferred.succeed(writerFree, undefined);
      yield* Fiber.join(write);
      if (waitingOn === "earlier write" && earlierWrite !== undefined)
        yield* Fiber.join(earlierWrite);
      assert.deepEqual(
        yield* Queue.takeAll(recorder.output),
        // A write still waiting on its own thread's snapshots gains nothing from a shorter batch.
        !splits ? [[event(-1)], backlog] : [[event(-1)], ...backlog.map((raw) => [raw])],
      );
    }),
);

it.effect("splits a slow batch once a waiting write's own snapshot has run", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let first = true;
    const recorder = yield* recordBatches(
      Effect.gen(function* () {
        if (!first) return;
        first = false;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
      }),
    );
    const leading = yield* recorder
      .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(started);
    const own = snapshot("a", "a", "thread-a");
    const others = [0, 1, 2, 3].map((index) => snapshot(`b${index}`, "b", "thread-b"));
    const pulled = yield* Deferred.make<void>();
    const slow = yield* recorder
      .consume(
        Stream.fromArray([own, ...others]).pipe(
          Stream.tap((raw) =>
            raw === others.at(-1) ? Deferred.succeed(pulled, undefined) : Effect.void,
          ),
        ),
        (raw) => recorder.process(raw).pipe(Effect.andThen(TestClock.adjust("100 millis"))),
        Effect.succeed(false),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    const write = yield* recorder
      .barrier(Queue.offer(recorder.output, [control]), ["thread-a"])
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(leading);
    yield* Fiber.join(write);
    yield* Fiber.join(slow);
    assert.deepEqual(yield* Queue.takeAll(recorder.output), [
      [event(-1)],
      [own],
      [control],
      others,
    ]);
  }),
);

it.effect("keeps a slow batch whole while a waiting write's snapshot is queued past it", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let first = true;
    const recorder = yield* recordBatches(
      Effect.gen(function* () {
        if (!first) return;
        first = false;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
      }),
    );
    const leading = yield* recorder
      .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(started);
    // One batch holds 64 snapshots, so the write's own snapshot lands in the next one.
    const others = Array.from({ length: 64 }, (_, index) => snapshot(`b${index}`, "b", "thread-b"));
    const own = snapshot("a", "a", "thread-a");
    const pulled = yield* Deferred.make<void>();
    const slow = yield* recorder
      .consume(
        Stream.fromArray([...others, own]).pipe(
          Stream.tap((raw) => (raw === own ? Deferred.succeed(pulled, undefined) : Effect.void)),
        ),
        (raw) => recorder.process(raw).pipe(Effect.andThen(TestClock.adjust("100 millis"))),
        Effect.succeed(false),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    const write = yield* recorder
      .barrier(Queue.offer(recorder.output, [control]), ["thread-a"])
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(leading);
    yield* Fiber.join(write);
    yield* Fiber.join(slow);
    assert.deepEqual(yield* Queue.takeAll(recorder.output), [
      [event(-1)],
      others,
      [own],
      [control],
    ]);
  }),
);

const blockFirstCommit = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let first = true;
  const block = Effect.gen(function* () {
    if (!first) return;
    first = false;
    yield* Deferred.succeed(started, undefined);
    yield* Deferred.await(release);
  });
  return { started, release, block };
});

it.effect.each([
  { keys: ["a", "b", "a", "b", "a", "b"], kept: [0, 4, 5] },
  // A first appearance between two snapshots of an entity keeps the earlier snapshot.
  { keys: ["a", "b", "a", "b", "c", "a", "b"], kept: [0, 2, 3, 4, 5, 6] },
  // A step completed and reopened keeps its completion, which step durations are measured from.
  { keys: ["running", "completed", "running"], kept: [0, 1, 2] },
  // Nor does another kind of plan under the same ID fold into a todo list.
  { keys: ["running", "proposed", "running"], kept: [0, 1, 2] },
])("combines superseded snapshots queued behind a busy commit: $keys", ({ keys, kept }) =>
  Effect.gen(function* () {
    const writer = yield* blockFirstCommit;
    const recorder = yield* recordBatches(writer.block);
    const leading = yield* recorder
      .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(writer.started);
    const snapshots = keys.map((key, index) =>
      key === "running" || key === "completed" || key === "proposed"
        ? plan(key)
        : snapshot(key, `${key}:${index}`),
    );
    const pulled = yield* Deferred.make<void>();
    const consumer = yield* recorder
      .consume(
        Stream.fromIterable<ProviderAdapter.ProviderAdapterV2Event>(snapshots).pipe(
          Stream.tap((raw) =>
            raw === snapshots.at(-1) ? Deferred.succeed(pulled, undefined) : Effect.void,
          ),
        ),
        recorder.process,
        Effect.succeed(false),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(writer.release, undefined);
    yield* Fiber.join(leading);
    yield* Fiber.join(consumer);
    assert.deepEqual(yield* Queue.takeAll(recorder.output), [
      [event(-1)],
      kept.map((index) => snapshots[index]!),
    ]);
  }),
);

it.effect("fails a stream with its write error when a combined earlier snapshot is dropped", () =>
  Effect.gen(function* () {
    const writer = yield* blockFirstCommit;
    const recorder = yield* recordBatches(writer.block);
    const leading = yield* recorder
      .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(writer.started);
    // "a:1" is combined into "a:3", which follows the failed "b:2".
    const snapshots = ["b", "a", "b", "a"].map((key, index) => snapshot(key, `${key}:${index}`));
    const pulled = yield* Deferred.make<void>();
    const consumer = yield* recorder
      .consume(
        Stream.fromIterable(snapshots).pipe(
          Stream.tap((raw) =>
            raw === snapshots.at(-1) ? Deferred.succeed(pulled, undefined) : Effect.void,
          ),
        ),
        (raw) => (raw === snapshots[2] ? Effect.fail("write failed") : recorder.process(raw)),
        Effect.succeed(false),
      )
      .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(writer.release, undefined);
    yield* Fiber.join(leading);
    const exit = yield* Fiber.join(consumer);
    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit)) {
      assert.isFalse(Cause.hasInterruptsOnly(exit.cause));
      const error = Cause.squash(exit.cause);
      assert.strictEqual(
        ProviderCommitBatch.isCommitBatchError(error) ? error.cause : error,
        "write failed",
      );
    }
  }),
);

it.effect.each([
  // "b:2" fails in the transaction that holds "a:3", and that transaction fails.
  { name: "the transaction holding the rest fails", slow: [0], failure: "disk full" },
  // "b:2" fails alone in a transaction that fails; "a:3" lands in a later one.
  { name: "the failed write's own transaction fails", slow: [0, 2], failure: "disk full" },
  // "b:2" fails in a transaction that commits; the later one holding "a:3" fails.
  { name: "a later transaction fails", slow: [2], failure: "write failed" },
])(
  "fails a combined earlier snapshot with what stopped its stream when $name",
  ({ slow, failure }) =>
    Effect.gen(function* () {
      const writer = yield* blockFirstCommit;
      let commits = 0;
      const coordinator = yield* ProviderCommitBatch.make(
        (work) =>
          Effect.gen(function* () {
            yield* writer.block;
            const commit = ++commits;
            yield* work;
            if (commit === 3)
              return yield* new ProviderCommitBatch.CommitBatchError({ cause: "disk full" });
          }),
        true,
      );
      const leading = yield* coordinator
        .consume(Stream.make(event(-1)), () => Effect.void, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(writer.started);
      // "a:1" is combined into "a:3". A waiting write splits the batch after a slow snapshot.
      const snapshots = ["b", "a", "b", "a"].map((key, index) => snapshot(key, `${key}:${index}`));
      const pulled = yield* Deferred.make<void>();
      const consumer = yield* coordinator
        .consume(
          Stream.fromIterable(snapshots).pipe(
            Stream.tap((raw) =>
              raw === snapshots.at(-1) ? Deferred.succeed(pulled, undefined) : Effect.void,
            ),
          ),
          (raw) =>
            (slow.includes(snapshots.indexOf(raw))
              ? TestClock.adjust("100 millis")
              : Effect.void
            ).pipe(
              Effect.andThen(raw === snapshots[2] ? Effect.fail("write failed") : Effect.void),
            ),
          Effect.succeed(false),
        )
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);
      const writerFree = yield* Deferred.make<void>();
      const write = yield* coordinator
        .barrier(Deferred.await(writerFree), ["other-thread"])
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.succeed(writer.release, undefined);
      yield* Fiber.join(leading);
      const exit = yield* Fiber.join(consumer);
      yield* Deferred.succeed(writerFree, undefined);
      yield* Fiber.join(write);
      assert.isAtLeast(commits, 3);
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        let error = Cause.squash(exit.cause);
        while (ProviderCommitBatch.isCommitBatchError(error)) error = error.cause;
        assert.strictEqual(error, failure);
      }
    }),
);

it.effect("makes streams wait to read more once the shared backlog is full", () =>
  Effect.gen(function* () {
    const writer = yield* blockFirstCommit;
    const recorder = yield* recordBatches(writer.block);
    const leading = yield* recorder
      .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(writer.started);
    let arrivals = 0;
    const streams = Array.from({ length: 5 }, (_, stream) =>
      Array.from({ length: 64 }, (_, n) => snapshot(`${stream}:${n}`, `${stream}:${n}`)),
    );
    const consumers = yield* Effect.forEach(streams, (snapshots) =>
      recorder
        .consume(
          Stream.fromIterable(snapshots).pipe(
            Stream.tap(() =>
              Effect.sync(() => {
                arrivals++;
              }),
            ),
          ),
          recorder.process,
          Effect.succeed(false),
        )
        .pipe(Effect.forkScoped({ startImmediately: true })),
    );
    yield* TestClock.adjust(0);
    // 256 queued, plus at most one read per stream waiting for room.
    assert.isAtMost(arrivals, 256 + streams.length);
    yield* Deferred.succeed(writer.release, undefined);
    yield* Fiber.join(leading);
    yield* Effect.forEach(consumers, Fiber.join, { discard: true });
    assert.lengthOf((yield* Queue.takeAll(recorder.output)).flat(), 1 + 5 * 64);
  }),
);

it.effect.each([false, true])(
  "orders a backlog by focus, thread kind and a finishing control with starved=%s",
  (starved) =>
    Effect.gen(function* () {
      const writer = yield* blockFirstCommit;
      const recorder = yield* recordBatches(writer.block, (threadId) => threadId === "focused");
      const leading = yield* recorder
        .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(writer.started);
      const streams = [
        { name: "subagent", delegated: true, finishing: false },
        { name: "main", delegated: false, finishing: false },
        { name: "finishing", delegated: false, finishing: true },
        { name: "focused", delegated: false, finishing: false },
      ];
      const pulled = yield* Deferred.make<void>();
      let arrivals = 0;
      const consumers = yield* Effect.forEach(streams, ({ name, delegated, finishing }) =>
        recorder
          .consume(
            // Open streams, so only the control marks a stream as finishing; EOF would too.
            Stream.concat(
              Stream.make(snapshot(name, name, name), ...(finishing ? [control] : [])),
              Stream.never,
            ).pipe(
              Stream.tap(() =>
                ++arrivals === streams.length + 1
                  ? Deferred.succeed(pulled, undefined)
                  : Effect.void,
              ),
            ),
            recorder.process,
            Effect.succeed(false),
            Effect.succeed(true),
            { threadId: name, delegated },
          )
          .pipe(Effect.forkScoped({ startImmediately: true })),
      );
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(starved ? "30 seconds" : 0);
      yield* Deferred.succeed(writer.release, undefined);
      yield* Fiber.join(leading);
      const outputs = yield* Queue.takeN(recorder.output, 3);
      yield* Effect.forEach(consumers, Fiber.interrupt, { discard: true });
      // Waiting 30 seconds ranks a subagent like a main thread.
      const order = starved
        ? ["focused", "finishing", "subagent", "main"]
        : ["focused", "finishing", "main", "subagent"];
      assert.deepEqual(Array.from(outputs), [
        [event(-1)],
        order.map((name) => snapshot(name, name, name)),
        [control],
      ]);
    }),
);

it.effect("ranks a stream first while a write waits on its snapshots", () =>
  Effect.gen(function* () {
    const writer = yield* blockFirstCommit;
    const recorder = yield* recordBatches(writer.block, (threadId) => threadId === "focused");
    const leading = yield* recorder
      .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(writer.started);
    const streams = [
      { name: "subagent", delegated: true },
      { name: "main", delegated: false },
      { name: "focused", delegated: false },
    ];
    const pulled = yield* Deferred.make<void>();
    let arrivals = 0;
    const consumers = yield* Effect.forEach(streams, ({ name, delegated }) =>
      recorder
        .consume(
          Stream.concat(Stream.make(snapshot(name, name, name)), Stream.never).pipe(
            Stream.tap(() =>
              ++arrivals === streams.length ? Deferred.succeed(pulled, undefined) : Effect.void,
            ),
          ),
          recorder.process,
          Effect.succeed(false),
          Effect.succeed(true),
          { threadId: name, delegated },
        )
        .pipe(Effect.forkScoped({ startImmediately: true })),
    );
    yield* Deferred.await(pulled);
    const write = yield* recorder
      .barrier(Queue.offer(recorder.output, [secondWrite]).pipe(Effect.asVoid), ["subagent"])
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(writer.release, undefined);
    yield* Fiber.join(leading);
    yield* Fiber.join(write);
    const outputs = yield* Queue.takeAll(recorder.output);
    yield* Effect.forEach(consumers, Fiber.interrupt, { discard: true });
    assert.deepEqual(Array.from(outputs).slice(0, 2), [
      [event(-1)],
      ["subagent", "focused", "main"].map((name) => snapshot(name, name, name)),
    ]);
    assert.deepEqual(Array.from(outputs).at(-1), [secondWrite]);
  }),
);

it.effect.each(["failure", "stop"] as const)(
  "flushes the prefix and respects a source %s barrier",
  (mode) =>
    Effect.gen(function* () {
      const seen: ProviderAdapter.ProviderAdapterV2Event[] = [];
      const coordinator = yield* ProviderCommitBatch.make((work) => work, true);
      const source =
        mode === "failure"
          ? Stream.concat(Stream.make(event(1), event(2)), Stream.fail("provider failed"))
          : Stream.make(event(1), control, event(2));
      const exit = yield* coordinator
        .consume(
          source,
          (raw) =>
            Effect.sync(() => {
              seen.push(raw);
            }),
          Effect.succeed(mode === "stop"),
        )
        .pipe(Effect.exit);
      assert.deepEqual(seen, mode === "failure" ? [event(1), event(2)] : [event(1), control]);
      assert.equal(Exit.isFailure(exit), mode === "failure");
      assert.equal(
        yield* coordinator.barrier(Effect.succeed("still available")),
        "still available",
      );
    }),
);

it.effect("keeps a write ahead of later snapshots and writes for its threads", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let first = true;
    const recorder = yield* recordBatches(
      Effect.gen(function* () {
        if (!first) return;
        first = false;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
      }),
    );
    const consume = (raw: ProviderAdapter.ProviderAdapterV2Event) =>
      recorder
        .consume(Stream.make(raw), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const busy = event(0, "busy", "busy-thread");
    const before = event(1, "before", "parent-thread");
    const after = event(2, "after", "child-thread");
    const unrelated = event(3, "unrelated", "other-thread");
    const leading = yield* consume(busy);
    yield* Deferred.await(started);
    const queuedBefore = yield* consume(before);
    yield* TestClock.adjust(0);
    const write = yield* recorder
      .barrier(Queue.offer(recorder.output, [control]).pipe(Effect.asVoid), [
        "parent-thread",
        "child-thread",
      ])
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const laterWrite = yield* recorder
      .barrier(Queue.offer(recorder.output, [secondWrite]).pipe(Effect.asVoid), ["child-thread"])
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const queuedAfter = yield* consume(after);
    const queuedUnrelated = yield* consume(unrelated);
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(leading);
    yield* Fiber.join(queuedBefore);
    yield* Fiber.join(write);
    yield* Fiber.join(laterWrite);
    yield* Fiber.join(queuedAfter);
    yield* Fiber.join(queuedUnrelated);
    assert.deepEqual(yield* Queue.takeAll(recorder.output), [
      [busy],
      [before, unrelated],
      [control],
      [secondWrite],
      [after],
    ]);
  }),
);

it.effect.each(["failure", "end"] as const)(
  "ends a stream on %s only after other streams' earlier snapshots and writes commit",
  (mode) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let first = true;
      const recorder = yield* recordBatches(
        Effect.gen(function* () {
          if (!first) return;
          first = false;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }),
      );
      const busy = event(0, "busy", "busy-thread");
      const completed = event(1, "completed", "child-thread");
      const leading = yield* recorder
        .consume(Stream.make(busy), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      const other = yield* recorder
        .consume(Stream.make(completed), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust(0);
      // The write is still committing when the snapshot it waited on lands.
      const committing = yield* Deferred.make<void>();
      const write = yield* recorder
        .barrier(
          Deferred.await(committing).pipe(
            Effect.andThen(Queue.offer(recorder.output, [secondWrite])),
            Effect.asVoid,
          ),
          ["child-thread"],
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const ending = yield* recorder
        .consume(
          mode === "failure" ? Stream.fail("runtime lost") : Stream.empty,
          recorder.process,
          Effect.succeed(false),
        )
        .pipe(
          Effect.exit,
          Effect.andThen(Queue.offer(recorder.output, [control])),
          Effect.forkScoped({ startImmediately: true }),
        );
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(leading);
      yield* Fiber.join(other);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(committing, undefined);
      yield* Fiber.join(write);
      yield* Fiber.join(ending);
      assert.deepEqual(yield* Queue.takeAll(recorder.output), [
        [busy],
        [completed],
        [secondWrite],
        [control],
      ]);
    }),
);

it.effect.each(["a snapshot it queued", "its run"] as const)(
  "runs a control after other streams' earlier work on the thread of %s",
  (mode) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let commits = 0;
      const recorder = yield* recordBatches(
        Effect.gen(function* () {
          if (++commits !== (mode === "its run" ? 1 : 2)) return;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
        }),
      );
      const own = event(1, "own", "shared-thread");
      const other = event(2, "other", "shared-thread");
      const busy = event(0, "busy", "busy-thread");
      const input = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const consumer = yield* recorder
        .consume(
          Stream.fromQueue(input),
          recorder.process,
          Effect.succeed(true),
          Effect.succeed(true),
          mode === "its run" ? { threadId: "shared-thread", delegated: false } : undefined,
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      if (mode === "a snapshot it queued") {
        yield* Queue.offer(input, own);
        assert.deepEqual(yield* Queue.take(recorder.output), [own]);
      }
      const leading = yield* recorder
        .consume(Stream.make(busy), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(started);
      const otherStream = yield* recorder
        .consume(Stream.make(other), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust(0);
      const unblock = yield* Deferred.make<void>();
      const unrelatedWrite = yield* recorder
        .barrier(
          Deferred.await(unblock).pipe(
            Effect.andThen(Queue.offer(recorder.output, [secondWrite])),
            Effect.asVoid,
          ),
          ["other-thread"],
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Queue.offer(input, control);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(leading);
      yield* Fiber.join(otherStream);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(unblock, undefined);
      yield* Fiber.join(consumer);
      yield* Fiber.join(unrelatedWrite);
      assert.deepEqual(yield* Queue.takeAll(recorder.output), [
        [busy],
        [other],
        [control],
        [secondWrite],
      ]);
    }),
);

it.effect("does not force a separate commit for every consumer that ends", () =>
  Effect.gen(function* () {
    const pulled = yield* Deferred.make<void>();
    let arrivals = 0;
    const coordinator = yield* recordBatches();
    for (let index = 0; index < 10; index++) {
      yield* coordinator
        .consume(
          Stream.make(event(index)).pipe(
            Stream.tap(() =>
              ++arrivals === 10 ? Deferred.succeed(pulled, undefined) : Effect.void,
            ),
          ),
          coordinator.process,
          Effect.succeed(false),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
    }
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    yield* coordinator.barrier(Effect.void);
    assert.deepEqual(
      (yield* Queue.takeAll(coordinator.output)).map((batch) => batch.length),
      [10],
    );
  }),
);

it.effect("settles calls made after the coordinator's scope closes", () =>
  Effect.gen(function* () {
    const coordinator = yield* ProviderCommitBatch.make((work) => work, true).pipe(Effect.scoped);
    const exit = yield* coordinator
      .barrier(Effect.die("must not execute after shutdown"))
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
  }),
);
