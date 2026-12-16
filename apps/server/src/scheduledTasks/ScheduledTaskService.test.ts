import * as NodeUtil from "node:util";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderPoolId,
  RunId,
  ScheduledTaskError,
  ScheduledTaskId,
  type ScheduledTaskUpsertInput,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import { makeRun, makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const awaitRunningTurn = (
  threadManagement: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) =>
  threadManagement
    .streamStoredEventsFrom({
      threadId,
      afterSequence: 0,
      eventType: "provider-turn.updated",
    })
    .pipe(
      Stream.filter(
        ({ event }) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.runHead,
      Effect.asVoid,
    );

const seedThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: Parameters<typeof makeThread>[2] = {},
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`seed:thread:${threadId}:${DateTime.toEpochMillis(now)}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId, now, { projectId, ...overrides }),
        },
      ],
    });
  });

const insertRow = (
  sql: SqlClient.SqlClient,
  row: {
    id: string | null;
    next: string | null;
    enabled: number;
    status: string;
    scheduleJson?: string;
    prompt?: string;
  },
  now: string,
) =>
  sql`INSERT INTO scheduled_tasks ${sql.insert({
    task_id: row.id,
    title: "task",
    prompt: row.prompt ?? "Run task",
    enabled: row.enabled,
    schedule_json: row.scheduleJson ?? '{"type":"interval","everyMs":60000}',
    project_id: "project:test",
    thread_id: null,
    workspace_strategy_json: '{"type":"root"}',
    model_selection_json: '{"instanceId":"codex","model":"gpt-5"}',
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_by: "user",
    creation_source: "web",
    created_at: now,
    updated_at: now,
    next_run_at: row.next,
    last_run_at: null,
    last_run_status: row.status,
    last_run_error: null,
    run_count: 0,
  })}`;

it.effect("loads only due tasks and skips corrupt due rows without decoding settled tasks", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-09-09T12:00:00.000Z";
    const secret = "PROMPT-SECRET-DO-NOT-LOG";
    const credential = "CREDENTIAL-SECRET-DO-NOT-LOG";
    for (const row of [
      { id: "due-now", next: now, enabled: 1, status: "never" },
      { id: "", next: now, enabled: 1, status: "never" },
      { id: "   ", next: now, enabled: 1, status: "never" },
      { id: null, next: now, enabled: 1, status: "never" },
      {
        id: "due-earlier",
        next: "2026-09-09T11:00:00.000Z",
        enabled: 1,
        status: "failed",
      },
      {
        id: "future-expanded-year",
        next: "+010000-01-01T00:00:00.000Z",
        enabled: 1,
        status: "never",
        scheduleJson: '{"type":"interval","everyMs":251613345600000}',
      },
      { id: "due-bad-date", next: "", enabled: 1, status: "never" },
      {
        id: "due-corrupt",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "due-cred",
        next: now,
        enabled: 1,
        status: "never",
        scheduleJson: `{"type":"interval","everyMs":"${credential}"}`,
      },
      { id: "disabled", next: now, enabled: 0, status: "never", scheduleJson: "broken" },
      {
        id: "future",
        next: "2026-09-09T12:00:00.001Z",
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      {
        id: "unscheduled",
        next: null,
        enabled: 1,
        status: "never",
        scheduleJson: "broken",
      },
      { id: "running", next: now, enabled: 1, status: "running", scheduleJson: "broken" },
    ]) {
      yield* insertRow(sql, { ...row, prompt: secret }, now);
    }
    const warnings: unknown[] = [];
    const tasks = yield* ScheduledTaskService.listDueTasks(DateTime.makeUnsafe(now)).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(message);
          }),
        ]),
      ),
    );
    assert.deepEqual(
      tasks.map((task) => task.id),
      ["due-earlier", "due-now"],
    );
    assert.equal(warnings.length, 6);
    const annotations = warnings.map(
      (warning) => (warning as ReadonlyArray<unknown>)[1] as Record<string, unknown>,
    );
    assert.deepEqual(
      annotations.map((annotation) => annotation.taskId),
      ["due-bad-date", null, "", "   ", "due-corrupt", "due-cred"],
    );
    const causes = annotations.map((annotation) => annotation.cause);
    assert.deepEqual(
      causes.map((cause) => (isScheduledTaskError(cause) ? cause.taskId : undefined)),
      [undefined, undefined, undefined, undefined, "due-corrupt", "due-cred"],
    );
    for (const cause of causes) {
      if (cause !== undefined) assert.isTrue(isScheduledTaskError(cause));
    }
    const rendered = NodeUtil.inspect(annotations, { depth: null });
    assert.isFalse(rendered.includes(secret));
    assert.isFalse(rendered.includes(credential));
    const running = yield* sql<{
      last_run_status: string;
    }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'running'`;
    assert.equal(running[0]?.last_run_status, "running");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "releases interrupted runs on startup and still executes due tasks, skipping corrupt rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-09-09T12:00:00.000Z";
      const hugeInterval = '{"type":"interval","everyMs":9000000000000000}';
      for (const row of [
        { id: "stuck-valid", next: now, status: "running" },
        { id: "stuck-corrupt", next: now, status: "running", scheduleJson: "broken" },
        { id: "stuck-huge", next: now, status: "running", scheduleJson: hugeInterval },
        { id: null, next: now, status: "running" },
        { id: "due-bad-date", next: "", status: "never" },
        { id: "due-healthy", next: now, status: "never" },
        { id: "due-huge", next: now, status: "never", scheduleJson: hugeInterval },
        { id: "due-second", next: now, status: "never" },
        { id: "due-third", next: now, status: "never" },
      ]) {
        yield* insertRow(sql, { ...row, enabled: 1 }, now);
      }

      yield* TestClock.setTime(Date.parse(now) + 1_000);
      const dispatched = yield* Ref.make(0);
      const lastDispatched = yield* Deferred.make<void>();
      const releaseLast = yield* Deferred.make<void>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            makeScheduledTaskServiceLayer({
              sql,
              decorateLaunch: (real) => ({
                ...real,
                launch: () =>
                  Ref.updateAndGet(dispatched, (n) => n + 1).pipe(
                    Effect.andThen((n) =>
                      n === 4
                        ? Deferred.succeed(lastDispatched, undefined).pipe(
                            Effect.andThen(Deferred.await(releaseLast)),
                          )
                        : Effect.void,
                    ),
                    Effect.andThen(Effect.die(new Error("test launch failure"))),
                  ),
              }),
            }),
          );
          // The poll delays before its first pass; advance the frozen clock once.
          yield* TestClock.adjust("6 seconds");
          yield* Deferred.await(lastDispatched);
          const inflight = yield* sql<{
            last_run_status: string;
          }>`SELECT last_run_status FROM scheduled_tasks WHERE task_id = 'due-third'`;
          assert.equal(inflight[0]?.last_run_status, "running");
          yield* Deferred.succeed(releaseLast, undefined);
        }),
      );

      const rows = yield* sql<{
        task_id: string | null;
        last_run_status: string;
        last_run_error: string | null;
        next_run_at: string | null;
        run_count: number;
      }>`SELECT task_id, last_run_status, last_run_error, next_run_at, run_count
       FROM scheduled_tasks ORDER BY task_id`;
      const byId = new Map(rows.map((row) => [row.task_id, row]));
      assert.equal(rows.length, 9);
      assert.equal(byId.get("stuck-valid")?.last_run_status, "failed");
      assert.isNotNull(byId.get("stuck-valid")?.next_run_at);
      assert.equal(byId.get("stuck-corrupt")?.last_run_status, "failed");
      assert.equal(byId.get(null)?.last_run_status, "failed");
      const stuckHuge = byId.get("stuck-huge");
      assert.equal(stuckHuge?.last_run_status, "failed");
      assert.isNull(stuckHuge?.next_run_at);
      for (const id of ["stuck-valid", "stuck-corrupt", "stuck-huge", null]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_error, "Run was interrupted by a server restart.");
        assert.equal(row?.run_count, 1);
      }
      for (const id of ["due-healthy", "due-huge", "due-second"]) {
        const row = byId.get(id);
        assert.equal(row?.last_run_status, "failed");
        assert.isTrue(row?.last_run_error?.includes("test launch failure") === true);
        assert.equal(row?.run_count, 1);
      }
      assert.isNull(byId.get("due-huge")?.next_run_at);
      assert.equal(byId.get("due-bad-date")?.last_run_status, "never");
      assert.equal(byId.get("due-bad-date")?.run_count, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

const restartAfterInterruptedRun = (accepted: boolean, schedule: "once" | "interval" = "once") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runAt = "2026-09-09T12:00:00.000Z";
    const startedAt = "2026-09-09T12:00:01.000Z";
    yield* insertRow(
      sql,
      {
        id: "once-interrupted",
        next: runAt,
        enabled: 1,
        status: "running",
        scheduleJson:
          schedule === "once"
            ? `{"type":"once","runAt":"${runAt}"}`
            : '{"type":"interval","everyMs":3600000}',
      },
      runAt,
    );
    yield* sql`UPDATE scheduled_tasks SET last_run_at = ${startedAt} WHERE task_id = 'once-interrupted'`;
    if (accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:once-interrupted:${Date.parse(startedAt)}:scheduled`}, 'thread',
          'thread:once', 'thread.launch', ${startedAt}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:once"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
    }>`SELECT last_run_status, next_run_at FROM scheduled_tasks WHERE task_id = 'once-interrupted'`;
    return { launches: yield* Ref.get(launches), row };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect("a one-time run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false);
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a one-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true);
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, null);
  }),
);

it.effect("an interval run a restart interrupted before dispatch still sends its prompt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(false, "interval");
    assert.deepEqual(launches, ["Run task"]);
    assert.notEqual(row?.last_run_status, "failed");
  }),
);

it.effect("a restart does not resend an interval run with an accepted receipt", () =>
  Effect.gen(function* () {
    const { launches, row } = yield* restartAfterInterruptedRun(true, "interval");
    assert.deepEqual(launches, []);
    // The next run stays on the hourly cadence of the slot that was due.
    assert.equal(row?.next_run_at, "2026-09-09T13:00:00.000Z");
  }),
);

const restartAfterInterruptedFixedTimeRun = (options: {
  readonly accepted: boolean;
  readonly slotAlreadyCompleted?: boolean;
  readonly rescheduledForTomorrow?: boolean;
  readonly storedNextAfterSlot?: boolean;
  readonly restartBeforeSlot?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (hour: number, minute: number, day: number, second = 0) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 9, day, hour, minute, second, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    const slot = at(9, 0, 9);
    const nextSlot = at(9, 0, 10);
    const startedAt =
      options.rescheduledForTomorrow || options.storedNextAfterSlot
        ? at(8, 59, 9, 59)
        : options.slotAlreadyCompleted
          ? at(9, 2, 9)
          : at(9, 0, 9, 1);
    const slotIso = DateTime.formatIso(DateTime.toUtc(slot));
    const nextSlotIso = DateTime.formatIso(DateTime.toUtc(nextSlot));
    const startedAtIso = DateTime.formatIso(DateTime.toUtc(startedAt));
    const initialRunCount = options.slotAlreadyCompleted ? 1 : 0;
    yield* insertRow(
      sql,
      {
        id: "fixed-interrupted",
        next: options.storedNextAfterSlot
          ? DateTime.formatIso(DateTime.toUtc(at(10, 0, 9)))
          : options.slotAlreadyCompleted || options.rescheduledForTomorrow
            ? nextSlotIso
            : slotIso,
        enabled: 1,
        status: "running",
        scheduleJson: '{"type":"fixed_time","timeOfDay":"09:00"}',
      },
      options.rescheduledForTomorrow
        ? DateTime.formatIso(DateTime.toUtc(at(9, 0, 9, 30)))
        : slotIso,
    );
    yield* sql`
      UPDATE scheduled_tasks
      SET last_run_at = ${startedAtIso}, run_count = ${initialRunCount}
      WHERE task_id = 'fixed-interrupted'
    `;
    if (options.accepted) {
      yield* sql`
        INSERT INTO orchestration_command_receipts
          (command_id, aggregate_kind, aggregate_id, command_type, accepted_at, result_sequence, status, error)
        VALUES (${`scheduled-task:fixed-interrupted:${DateTime.toEpochMillis(startedAt)}:scheduled`}, 'thread',
          'thread:fixed', 'thread.launch', ${startedAtIso}, 1, 'accepted', NULL)
      `;
    }

    yield* TestClock.setTime(
      options.restartBeforeSlot
        ? DateTime.toEpochMillis(slot) - 2_000
        : DateTime.toEpochMillis(startedAt) + 60_000,
    );
    const launches = yield* Ref.make<ReadonlyArray<string>>([]);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Layer.build(
          makeScheduledTaskServiceLayer({
            sql,
            decorateLaunch: (real) => ({
              ...real,
              launch: (input) =>
                Ref.update(launches, (all) => [...all, input.initialMessage?.text ?? ""]).pipe(
                  Effect.as(makeStubLaunchResult(ThreadId.make("thread:fixed"), input)),
                ),
            }),
          }),
        );
        yield* TestClock.adjust("6 seconds");
      }),
    );

    const [row] = yield* sql<{
      last_run_status: string;
      next_run_at: string | null;
      run_count: number;
    }>`SELECT last_run_status, next_run_at, run_count FROM scheduled_tasks WHERE task_id = 'fixed-interrupted'`;
    return { launches: yield* Ref.get(launches), row, nextSlotIso };
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));

it.effect(
  "a fixed-time run a restart interrupted before dispatch still sends its prompt within the grace period",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
      });
      assert.deepEqual(launches, ["Run task"]);
      assert.equal(row?.last_run_status, "succeeded");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 1);
    }),
);

it.effect("a restart after the clock stepped back before the slot still sends an unsent run", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      restartBeforeSlot: true,
    });
    assert.deepEqual(launches, ["Run task"]);
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect("a fixed-time run a restart interrupted after dispatch is not sent again", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.last_run_status, "failed");
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect(
  "a fixed-time manual run interrupted before dispatch does not re-fire an already-completed slot",
  () =>
    Effect.gen(function* () {
      const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
        accepted: false,
        slotAlreadyCompleted: true,
      });
      assert.deepEqual(launches, []);
      assert.equal(row?.last_run_status, "failed");
      assert.equal(row?.next_run_at, nextSlotIso);
      assert.equal(row?.run_count, 2);
    }),
);

it.effect("a restart keeps tomorrow's slot when a task was rescheduled during a run", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      rescheduledForTomorrow: true,
    });
    assert.deepEqual(launches, []);
    assert.equal(row?.next_run_at, nextSlotIso);
    assert.equal(row?.run_count, 1);
  }),
);

it.effect("a restart still sends today's slot when the stored time is from another zone", () =>
  Effect.gen(function* () {
    const { launches, row, nextSlotIso } = yield* restartAfterInterruptedFixedTimeRun({
      accepted: false,
      storedNextAfterSlot: true,
    });
    assert.deepEqual(launches, ["Run task"]);
    assert.equal(row?.next_run_at, nextSlotIso);
  }),
);

it.effect("thread cleanup notifies subscribers and a finishing run cannot recreate the task", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:deleted-during-run");
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const subscribed = yield* Deferred.make<void>();
    const running = yield* Deferred.make<void>();
    const removed = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Effect.die("test dispatch failure")),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:deleted-during-run"),
        title: "Check orchestration",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.subscribeList().pipe(
        Stream.runForEach(({ tasks }) => {
          const current = tasks.find((candidate) => candidate.id === task.id);
          if (current === undefined) return Deferred.succeed(removed, undefined);
          return current.lastRunStatus === "running"
            ? Deferred.succeed(running, undefined)
            : Deferred.succeed(subscribed, undefined);
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Deferred.await(running);
      const refused = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(refused.message, "Schedule task is already running.");
      yield* service.deleteForThread(threadId);
      yield* Deferred.await(removed);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(run);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { status: "failed", error: "Weekly usage limit reached", mode: "queue", heldWarning: false },
  { status: "failed", error: "Weekly usage limit reached", mode: "queue", heldWarning: true },
  { status: "failed", error: "Weekly usage limit reached", mode: "auto", heldWarning: false },
  // A declined steer: the active run completes without it and the message moves on to run:3.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
  },
  // The turn completes before the steer lands; its fallback moves the message to run:3 only
  // once the steer settles.
  {
    status: "completed",
    error: "The run was stopped.",
    mode: "auto",
    heldWarning: false,
    movedTo: { runId: "run:3", status: "interrupted" },
    lateFallback: true,
  },
  { status: "interrupted", error: "The run was stopped.", mode: "queue", heldWarning: false },
  { status: "cancelled", error: "The run was cancelled.", mode: "queue", heldWarning: false },
  { status: "completed", error: null, mode: "queue", heldWarning: false },
  { status: "completed", error: null, mode: "queue", heldWarning: true },
  // Promoted to steer the active run: its own run is cancelled, its message joins run:1.
  {
    status: "cancelled",
    error: null,
    mode: "queue",
    heldWarning: true,
    movedTo: { runId: "run:1", status: "completed" },
  },
] as const)("a $mode run that ends $status (held: $heldWarning) records it", (outcome) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:quota");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const lateFallbackAction = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const watchingRun = yield* Deferred.make<void>();

    const layer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          Deferred.succeed(watchingRun, undefined).pipe(Effect.andThen(real.waitForThread(input))),
        awaitActiveSteerDelivery: (id, delivery) =>
          real
            .awaitActiveSteerDelivery(id, delivery)
            .pipe(Effect.andThen(Effect.flatten(Ref.get(lateFallbackAction)))),
      }),
    });

    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const startAt = yield* DateTime.now;
      const earlierRunId = RunId.make("run:1");

      yield* seedThread(threadId, projectId);
      if (outcome.mode === "auto") {
        yield* threadManagement.sendToThread({
          commandId: CommandId.make("command:quota:active-turn"),
          projectId,
          threadId,
          messageId: MessageId.make("message:active"),
          text: "Active turn",
          attachments: [],
          modelSelection,
          createdBy: "user",
          creationSource: "web",
          mode: "auto",
        });
        yield* effectWorker.drain();
        yield* awaitRunningTurn(threadManagement, threadId);
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:run-1"),
              type: "run.created",
              threadId,
              occurredAt: startAt,
              payload: makeRun(threadId, earlierRunId, startAt, {
                ordinal: 1,
                status: "completed",
                userMessageId: MessageId.make("message:earlier"),
              }),
            },
          ],
        });
      }

      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:quota"),
        title: "Quota bookkeeping",
        sendMode: outcome.mode,
        prompt: "Update the notes",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* service.runNow({ id: task.id });
      if (outcome.mode === "auto") {
        yield* effectWorker.drain();
      }
      yield* Deferred.await(watchingRun);

      const records = yield* threadManagement.getThreadRecords(threadId, ["runs", "messages"]);
      const taskMessage = records.messages.find((message) => message.scheduledTaskId === task.id)!;
      const trackedRun = records.runs.find((run) => run.id === taskMessage.runId)!;

      assert.isTrue((yield* service.list()).tasks[0]?.lastRunInProgress);

      if (outcome.heldWarning) {
        yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
          last_run_error = 'A previous occurrence is held in the thread queue. Resume or remove it to run this task again.'
          WHERE task_id = ${task.id}`;
      }

      const finishAt = yield* DateTime.now;
      const moveToRun3 = Effect.gen(function* () {
        const movedRunId = RunId.make("run:3");
        const movedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:moved-run"),
              type: "run.created",
              threadId,
              occurredAt: movedAt,
              payload: makeRun(threadId, movedRunId, movedAt, {
                ordinal: trackedRun.ordinal + 1,
                status: "interrupted",
                userMessageId: taskMessage.id,
              }),
            },
            {
              id: EventId.make("seed:quota:moved-message"),
              type: "message.updated",
              threadId,
              occurredAt: movedAt,
              payload: { ...taskMessage, runId: movedRunId, updatedAt: movedAt },
            },
          ],
        });
      }).pipe(Effect.orDie);

      if ("lateFallback" in outcome) {
        yield* Ref.set(lateFallbackAction, moveToRun3);
      }

      if (outcome.status === "failed") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:error-item"),
              type: "turn-item.updated",
              threadId,
              occurredAt: finishAt,
              payload: {
                id: TurnItemId.make("turn-item:quota:error"),
                threadId,
                runId: trackedRun.id,
                nodeId: trackedRun.rootNodeId!,
                providerThreadId: trackedRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 99,
                status: "failed",
                title: null,
                startedAt: finishAt,
                completedAt: finishAt,
                updatedAt: finishAt,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Weekly usage limit reached",
                  code: null,
                  retryable: true,
                },
              },
            },
            {
              id: EventId.make("seed:quota:failed-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "failed", completedAt: finishAt },
            },
          ],
        });
      } else if ("movedTo" in outcome && outcome.movedTo.runId === "run:3") {
        if (!("lateFallback" in outcome)) {
          yield* moveToRun3;
        }
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:completed-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "completed", completedAt: finishAt },
            },
          ],
        });
      } else if ("movedTo" in outcome && outcome.movedTo.runId === "run:1") {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:promoted-message"),
              type: "message.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...taskMessage, runId: earlierRunId, updatedAt: finishAt },
            },
            {
              id: EventId.make("seed:quota:cancelled-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: "cancelled", completedAt: finishAt },
            },
          ],
        });
      } else {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("seed:quota:terminal-run"),
              type: "run.updated",
              threadId,
              occurredAt: finishAt,
              payload: { ...trackedRun, status: outcome.status, completedAt: finishAt },
            },
          ],
        });
      }

      const finalTask = Option.getOrUndefined(
        yield* service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter(
            (current) =>
              current?.lastRunError === outcome.error && current.lastRunInProgress !== true,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(finalTask?.lastRunError, outcome.error);
      assert.equal(finalTask?.runCount, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a one-time task is removed once its turn completes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T07:00:00.000Z"));
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:once");
    const layer = makeScheduledTaskServiceLayer({ sql });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* seedThread(threadId, projectId);
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:once"),
        title: "Release notes",
        prompt: "Draft the release notes",
        enabled: true,
        schedule: { type: "once", runAt: "2026-11-01T07:01:00.000Z" },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const dispatched = service.subscribeList().pipe(
        Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
        Stream.filter((current) => current?.lastRunStatus === "succeeded"),
        Stream.runHead,
      );
      const removed = service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.every((candidate) => candidate.id !== task.id)),
        Stream.runHead,
      );
      const recorded = yield* Effect.forkChild(dispatched);
      const gone = yield* Effect.forkChild(removed);
      yield* TestClock.adjust("2 minutes");
      // The dispatch alone keeps it: the turn can still fail.
      assert.isNull(Option.getOrThrow(yield* Fiber.join(recorded))?.nextRunAt);
      const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"]);
      const run = runs[0]!;
      const completedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:once:completed"),
            type: "run.updated",
            threadId,
            occurredAt: completedAt,
            payload: { ...run, status: "completed", completedAt },
          },
        ],
      });
      yield* Fiber.join(gone);
      assert.lengthOf((yield* service.list()).tasks, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a declined steer reads as queued until its own run starts, however long it waits", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const threadId = ThreadId.make("thread:coordinator");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    } as const;
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const queuedWaits = yield* Ref.make(0);
    const watchingActiveRun = yield* Deferred.make<void>();
    const waitingAgain = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      adapters: [
        makeCapturingCodexAdapter(capturedTurns, {
          response: "ok",
          modelSelection,
          holdTurn: Effect.never,
        }),
      ],
      decorateThreadManagement: (real) => ({
        ...real,
        waitForThread: (input) =>
          input.untilStarted === true
            ? Ref.getAndUpdate(queuedWaits, (count) => count + 1).pipe(
                Effect.flatMap((count) => {
                  if (count === 0) {
                    // The first queued wait times out after a day; the watch waits again.
                    return real
                      .getProjectThreadRecords(
                        { projectId: input.projectId, threadId: input.threadId },
                        ["runs"],
                        { runIds: input.runId === undefined ? [] : [input.runId] },
                      )
                      .pipe(
                        Effect.map(({ runs }) => ({
                          threadId: input.threadId,
                          run: runs[0] ?? null,
                          timedOut: true,
                        })),
                      );
                  }
                  return Deferred.succeed(waitingAgain, undefined).pipe(
                    Effect.andThen(real.waitForThread(input)),
                  );
                }),
              )
            : Deferred.succeed(watchingActiveRun, undefined).pipe(
                Effect.andThen(real.waitForThread(input)),
              ),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const service = yield* ScheduledTaskService.ScheduledTaskService;

      yield* seedThread(threadId, projectId);
      yield* threadManagement.sendToThread({
        commandId: CommandId.make("command:watchdog:active-turn"),
        projectId,
        threadId,
        messageId: MessageId.make("message:active"),
        text: "Coordinating subagents",
        attachments: [],
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        mode: "auto",
      });
      yield* effectWorker.drain();
      yield* awaitRunningTurn(threadManagement, threadId);

      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:watchdog"),
        title: "Watchdog",
        sendMode: "auto",
        prompt: "Check on the subagents",
        enabled: true,
        schedule: { type: "interval", everyMs: 1_200_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const awaitQueued = (expected: boolean) =>
        service.subscribeList().pipe(
          Stream.map(({ tasks }) => tasks.find((candidate) => candidate.id === task.id)),
          Stream.filter((current) => (current?.lastRunQueued === true) === expected),
          Stream.runHead,
        );
      yield* service.runNow({ id: task.id });
      assert.notEqual((yield* service.list()).tasks[0]?.lastRunQueued, true);
      yield* Deferred.await(watchingActiveRun);

      const records = yield* threadManagement.getThreadRecords(threadId, ["messages"]);
      const taskMessage = records.messages.find((message) => message.scheduledTaskId === task.id)!;
      const requeuedRunId = RunId.make("run:3");
      const declinedAt = yield* DateTime.now;
      const requeuedRun = makeRun(threadId, requeuedRunId, declinedAt, {
        ordinal: 3,
        status: "queued",
        queuePosition: 1,
        userMessageId: taskMessage.id,
      });

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:watchdog:declined-message"),
            type: "message.updated",
            threadId,
            occurredAt: declinedAt,
            payload: { ...taskMessage, runId: requeuedRunId, updatedAt: declinedAt },
          },
          {
            id: EventId.make("seed:watchdog:declined-run"),
            type: "run.created",
            threadId,
            occurredAt: declinedAt,
            payload: requeuedRun,
          },
        ],
      });
      yield* awaitQueued(true);

      yield* Deferred.await(waitingAgain);
      const startedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:watchdog:requeued-started"),
            type: "run.updated",
            threadId,
            occurredAt: startedAt,
            payload: { ...requeuedRun, status: "running", startedAt },
          },
        ],
      });
      yield* awaitQueued(false);
      assert.equal((yield* service.list()).tasks[0]?.lastRunStatus, "succeeded");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a bound run follows its thread when promotion moves it mid-send", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const scratch = ProjectId.make("project:scratch");
    const promoted = ProjectId.make("project:promoted");
    const threadId = ThreadId.make("thread:promoted-during-run");
    const saving = yield* Deferred.make<void>();
    const resumeSave = yield* Deferred.make<void>();
    const sends = yield* Ref.make<Array<{ projectId: ProjectId; commandId: string; mode: string }>>(
      [],
    );
    // Saving reads it first. Then the rebind lands, and the promotion commits between the shell
    // read and the retry.
    const shellProjects = yield* Ref.make([promoted, scratch, promoted]);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.updateAndGet(sends, (all) => [
            ...all,
            { projectId: input.projectId, commandId: input.commandId, mode: input.mode },
          ]).pipe(
            Effect.flatMap((all) =>
              all.length < 3
                ? Effect.fail(
                    new ThreadManagementService.ThreadManagementThreadNotFoundError({
                      projectId: input.projectId,
                      threadId: input.threadId,
                    }),
                  )
                : real.sendToThread(input),
            ),
          ),
        getThreadShell: (id) =>
          real
            .getThreadShell(id)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null
                  ? Effect.succeed(null)
                  : Ref.modify(shellProjects, ([next, ...rest]) => [
                      { ...shell, projectId: next ?? promoted },
                      rest,
                    ]),
              ),
            ),
      }),
      decorateManagedFolders: (real) => ({
        ...real,
        isScratchProject: () =>
          Deferred.succeed(saving, undefined).pipe(
            Effect.andThen(Deferred.await(resumeSave)),
            Effect.as(true),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, promoted);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const input: ScheduledTaskUpsertInput = {
        id: ScheduledTaskId.make("task:promoted-during-run"),
        title: "Check in",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: promoted,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      };
      yield* service.upsert({ ...input, sendMode: "auto" });
      // A save from a client or tool that predates the mode keeps it.
      const { task } = yield* service.upsert(input);

      const result = yield* service.runNow({ id: task.id });

      assert.equal(result.threadId, threadId);
      const attempts = yield* Ref.get(sends);
      assert.deepEqual(
        attempts.map((attempt) => attempt.projectId),
        [promoted, scratch, promoted],
      );
      assert.equal(new Set(attempts.map((attempt) => attempt.commandId)).size, 1);
      assert.deepEqual(new Set(attempts.map((attempt) => attempt.mode)), new Set(["auto"]));
      const staleSave = yield* service
        .upsert({
          ...input,
          workspaceStrategy: { type: "worktree", branch: "task", baseRef: "main" },
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(saving);
      yield* service.upsert({ ...input, sendMode: "queue" });
      yield* Deferred.succeed(resumeSave, undefined);
      assert.equal((yield* Fiber.join(staleSave)).task.sendMode, "queue");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fresh-session task launches one thread, then starts each later run fresh in it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const launches = yield* Ref.make(0);
    const sends = yield* Ref.make<Array<{ threadId: ThreadId; freshContext?: boolean }>>([]);
    const launched = ThreadId.make("thread:fresh-session-task");
    const holdNextSave = yield* Ref.make(false);
    const heldSaves = yield* Queue.unbounded<Deferred.Deferred<void>>();
    const seedLaunched = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void, kick: () => Effect.void },
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
        launch: (input) =>
          Ref.update(launches, (n) => n + 1).pipe(
            Effect.andThen(Effect.flatten(Ref.get(seedLaunched))),
            Effect.as(makeStubLaunchResult(launched, input)),
          ),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        sendToThread: (input) =>
          Ref.update(sends, (all) => [
            ...all,
            {
              threadId: input.threadId,
              ...(input.freshContext === undefined ? {} : { freshContext: input.freshContext }),
            },
          ]).pipe(Effect.andThen(real.sendToThread(input))),
      }),
      // Only a worktree save asks, so a held one waits between its read and its write.
      decorateManagedFolders: (real) => ({
        ...real,
        isScratchProject: () =>
          Effect.gen(function* () {
            if (!(yield* Ref.getAndSet(holdNextSave, false))) return false;
            const release = yield* Deferred.make<void>();
            yield* Queue.offer(heldSaves, release);
            yield* Deferred.await(release);
            return false;
          }),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* Ref.set(
        seedLaunched,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("seed:fresh-session:launched"),
                type: "thread.created",
                threadId: launched,
                occurredAt: now,
                payload: makeThread(launched, now, { projectId }),
              },
            ],
          });
        }).pipe(Effect.orDie),
      );
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const raced = <A, E, E2>(
        stale: Effect.Effect<A, E>,
        concurrent: Effect.Effect<unknown, E2>,
      ) =>
        Effect.gen(function* () {
          yield* Ref.set(holdNextSave, true);
          const fiber = yield* Effect.forkChild(stale);
          const release = yield* Queue.take(heldSaves);
          yield* concurrent;
          yield* Deferred.succeed(release, undefined);
          return yield* Fiber.join(fiber);
        });
      const worktree = { type: "worktree", baseRef: "main" } as const;
      const input = {
        id: ScheduledTaskId.make("task:fresh-session"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...input, threadMode: "fresh_session" });

      assert.equal((yield* service.runNow({ id: input.id })).threadId, launched);
      // A form opened before the first run saves no thread; the binding stays.
      const { task } = yield* service.upsert({
        ...input,
        threadId: null,
        threadMode: "fresh_session",
      });
      assert.equal(task.threadId, launched);
      assert.equal(task.threadMode, "fresh_session");
      // A client that predates thread modes sends neither; both stay.
      const legacy = yield* service.upsert({ ...input, threadId: null });
      assert.equal(legacy.task.threadId, launched);
      assert.equal(legacy.task.threadMode, "fresh_session");
      yield* service.runNow({ id: input.id });

      assert.equal(yield* Ref.get(launches), 1);
      assert.deepEqual(yield* Ref.get(sends), [{ threadId: launched, freshContext: true }]);
      // Its thread stays in the old project, so moving the task leaves it for a new one.
      const moved = yield* service.upsert({
        ...input,
        projectId: ProjectId.make("project:moved"),
        threadId: launched,
      });
      assert.equal(moved.task.threadId, null);
      assert.equal(moved.task.threadMode, "fresh_session");
      const unbound = yield* service.upsert({ ...input, threadMode: "new_thread" });
      assert.equal(unbound.task.threadId, null);
      // Clearing the thread keeps the mode, so the next run starts a thread for later runs.
      yield* service.upsert({ ...input, threadId: launched, threadMode: "continue" });
      const cleared = yield* service.upsert({
        ...input,
        threadId: null,
        unbindThread: true,
        threadMode: "continue",
      });
      assert.equal(cleared.task.threadId, null);
      assert.equal(cleared.task.threadMode, "continue");
      // A save that read the binding before another client cleared it leaves it cleared, whether
      // it sends no thread or the thread it loaded.
      const bind = service.upsert({ ...input, threadId: launched, threadMode: "continue" });
      const unbind = service.upsert({
        ...input,
        threadId: null,
        unbindThread: true,
        threadMode: "continue",
      });
      for (const staleInput of [
        { ...input, workspaceStrategy: worktree },
        { ...input, workspaceStrategy: worktree, threadId: launched, threadMode: "continue" },
      ] as const) {
        yield* bind;
        const stale = yield* raced(service.upsert(staleInput), unbind);
        assert.equal(stale.task.threadId, null);
        assert.equal(stale.task.threadMode, "continue");
      }
      // Nor does a save that read a new-thread task undo a bind made meanwhile.
      yield* service.upsert({ ...input, threadMode: "new_thread" });
      const rebound = yield* raced(service.upsert({ ...input, workspaceStrategy: worktree }), bind);
      assert.equal(rebound.task.threadId, launched);
      assert.equal(rebound.task.threadMode, "continue");
      // A save that leaves the workspace as it read it keeps another client's change.
      const renamed = yield* raced(
        service.upsert({ ...input, title: "Renamed", workspaceStrategy: worktree }),
        service.upsert({ ...input, threadId: launched, workspaceStrategy: { type: "root" } }),
      );
      assert.equal(renamed.task.title, "Renamed");
      assert.deepEqual(renamed.task.workspaceStrategy, { type: "root" });
      // A save whose workspace and model came from an earlier read keeps the ones another client
      // stores during it.
      const develop = { type: "worktree", baseRef: "develop" } as const;
      const model = (name: string) => ({
        instanceId: ProviderInstanceId.make("codex"),
        model: name,
      });
      yield* service.upsert({ ...input, workspaceStrategy: worktree, modelSelection: model("a") });
      const checked = {
        expectedThreadId: launched,
        expected: {
          projectId: input.projectId,
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      } as const;
      const kept = yield* raced(
        service.upsert(
          { ...input, title: "Kept", workspaceStrategy: worktree },
          { ...checked, keepWorkspace: true, keepModelSelection: true },
        ),
        service.upsert({ ...input, workspaceStrategy: develop, modelSelection: model("b") }),
      );
      assert.equal(kept.task.title, "Kept");
      assert.deepEqual(kept.task.workspaceStrategy, develop);
      assert.deepEqual(kept.task.modelSelection, model("b"));
      // A workspace the caller resets on purpose is written even when it matches what it read.
      const reset = yield* raced(
        service.upsert({ ...input, workspaceStrategy: develop }, { keepWorkspace: false }),
        service.upsert({ ...input, workspaceStrategy: { type: "root" } }),
      );
      assert.deepEqual(reset.task.workspaceStrategy, develop);
      // A save checked against the project and modes is refused when one changes during it.
      const changed = yield* raced(
        service
          .upsert({ ...input, title: "Stale", workspaceStrategy: develop }, checked)
          .pipe(Effect.flip),
        service.upsert({ ...input, workspaceStrategy: develop, interactionMode: "plan" }),
      );
      assert.equal(changed.message, "The task changed while saving. Read the task again.");
      const stored = (yield* service.list()).tasks[0];
      assert.equal(stored?.title, input.title);
      assert.equal(stored?.interactionMode, "plan");
      yield* service.upsert({ ...input, threadId: launched, workspaceStrategy: { type: "root" } });
      // A save made for one binding is refused once the task is bound elsewhere.
      const refused = yield* raced(
        service
          .upsert({ ...input, workspaceStrategy: worktree }, { expectedThreadId: launched })
          .pipe(Effect.flip),
        unbind,
      );
      assert.equal(refused.message, "The task's thread changed while saving. Read the task again.");
      assert.equal((yield* service.list()).tasks[0]?.threadId, null);
      // Nor does it bring back a task deleted meanwhile.
      const gone = yield* raced(
        service
          .upsert({ ...input, workspaceStrategy: worktree }, { expectedThreadId: null })
          .pipe(Effect.flip),
        service.delete({ id: input.id }),
      );
      assert.equal(gone.message, "Schedule task not found.");
      assert.deepEqual((yield* service.list()).tasks, []);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a Run Now whose caller goes away mid-launch still binds the launched thread", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const started = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const launched = ThreadId.make("thread:caller-gone-task");
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void, kick: () => Effect.void },
      decorateLaunch: (real) => ({
        ...real,
        launch: (input) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.as(makeStubLaunchResult(launched, input)),
            Effect.uninterruptible,
          ),
      }),
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadShell: (id) =>
          id === launched
            ? Effect.succeed({
                projectId: ProjectId.make("project:test"),
                deletedAt: null,
              } as never)
            : real.getThreadShell(id),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(launched, ProjectId.make("project:test"));
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:caller-gone"),
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "fresh_session",
      });

      const run = yield* Effect.forkChild(service.runNow({ id: task.id }));
      yield* Deferred.await(started);
      yield* Effect.sync(() => run.interruptUnsafe());
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.await(run);

      const [stored] = (yield* service.list()).tasks;
      assert.equal(stored?.threadId, launched);
      assert.notEqual(stored?.lastRunStatus, "failed");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a launch that fails because the project is gone records that reason", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void, kick: () => Effect.void },
    });
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:orphaned");
      yield* service.upsert({
        id,
        title: "Nightly triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:removed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      } as const);
      const { task } = yield* service.runNow({ id });

      assert.equal(task.lastRunStatus, "failed");
      assert.equal(task.lastRunError, "Project not found.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect.each([
  { state: "departed", retarget: false, enabled: false },
  { state: "departing", retarget: false, enabled: true },
  { state: "departed", retarget: true, enabled: true },
] as const)(
  "a run refused because its thread is $state (retargeted mid-run: $retarget) leaves the task enabled: $enabled",
  (move) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:test");
      const movedThreadId = ThreadId.make("thread:moved");
      const hereThreadId = ThreadId.make("thread:here");
      const sending = yield* Deferred.make<void>();
      const retargeted = yield* Deferred.make<void>();
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void, kick: () => Effect.void },
        decorateThreadManagement: (real) => ({
          ...real,
          sendToThread: (input) =>
            (move.retarget
              ? Deferred.succeed(sending, undefined).pipe(
                  Effect.andThen(Deferred.await(retargeted)),
                )
              : Effect.void
            ).pipe(
              Effect.andThen(
                Effect.fail(
                  new Orchestrator.OrchestratorThreadMovedError({
                    commandId: input.commandId,
                    threadId: input.threadId,
                    label: "Work laptop",
                    state: move.state,
                  }),
                ),
              ),
            ),
        }),
      });
      yield* Effect.gen(function* () {
        yield* seedThread(movedThreadId, projectId);
        yield* seedThread(hereThreadId, projectId);
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const input = {
          id: ScheduledTaskId.make("task:moved"),
          title: "Claim credits",
          prompt: "Claim the emailed credits",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          threadId: movedThreadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        } as const;
        const { task } = yield* service.upsert(input);
        const run = yield* service.runNow({ id: task.id }).pipe(Effect.forkChild);
        if (move.retarget) {
          yield* Deferred.await(sending);
          yield* service.upsert({ ...input, threadId: hereThreadId });
          yield* Deferred.succeed(retargeted, undefined);
        }
        yield* Fiber.join(run);

        const [stored] = (yield* service.list()).tasks;
        assert.equal(stored?.lastRunStatus, "failed");
        assert.match(stored?.lastRunError ?? "", /Work laptop/);
        assert.equal(stored?.threadId, move.retarget ? "thread:here" : "thread:moved");
        assert.equal(stored?.enabled, move.enabled);
        assert.equal(stored?.nextRunAt === null, !move.enabled);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("refuses saving an enabled task above the policy ceiling", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const boundThreadId = ThreadId.make("thread:bound");
    const staleSaveRead = yield* Deferred.make<void>();
    const finishStaleSave = yield* Deferred.make<void>();
    const layer = makeScheduledTaskServiceLayer({
      sql,
      policy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
      }),
      // Only a worktree save asks, which holds that save between its read and its write.
      decorateManagedFolders: (real) => ({
        ...real,
        isScratchProject: () =>
          Deferred.succeed(staleSaveRead, undefined).pipe(
            Effect.andThen(Deferred.await(finishStaleSave)),
            Effect.as(false),
          ),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(boundThreadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const save = (enabled: boolean) =>
        service.upsert({
          id: ScheduledTaskId.make("task:above-ceiling"),
          title: "Nightly",
          prompt: "Check progress",
          enabled,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
      const refused = yield* save(true).pipe(Effect.flip);
      assert.equal(refused.message, "Example Corp limits threads to Auto-accept edits.");
      assert.lengthOf((yield* service.list()).tasks, 0);
      // A disabled task does not run, so it can still be saved.
      yield* save(false);
      assert.lengthOf((yield* service.list()).tasks, 1);
      // Nor can it be switched back on while its mode is above the ceiling.
      const reenabled = yield* service
        .setEnabled({ id: ScheduledTaskId.make("task:above-ceiling"), enabled: true })
        .pipe(Effect.flip);
      assert.equal(reenabled.message, "Example Corp limits threads to Auto-accept edits.");
      // A task bound to a thread runs in that thread's mode, so its own is not checked.
      const bound = {
        id: ScheduledTaskId.make("task:bound"),
        title: "Follow up",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      } as const;
      yield* service.upsert({ ...bound, threadId: boundThreadId });
      // Nor when an edit omits the thread it stays bound to.
      yield* service.upsert(bound);
      // An edit that read the binding is refused once the task is unbound, as its mode would be.
      const staleSave = yield* Effect.forkChild(
        service.upsert({ ...bound, workspaceStrategy: { type: "worktree", baseRef: "main" } }),
      );
      yield* Deferred.await(staleSaveRead);
      yield* service.upsert({ ...bound, unbindThread: true, runtimeMode: "auto-accept-edits" });
      yield* Deferred.succeed(finishStaleSave, undefined);
      const stale = yield* Fiber.join(staleSave).pipe(Effect.flip);
      assert.equal(stale.message, "The task's thread changed while saving. Read the task again.");
      const unbound = (yield* service.list()).tasks.find((task) => task.id === bound.id);
      assert.equal(unbound?.runtimeMode, "auto-accept-edits");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("checks a task's destination thread only when the destination changes", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = ProjectId.make("project:test");
    const otherProject = ProjectId.make("project:other");
    const destination = ThreadId.make("thread:destination");
    const archivedAt = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
    const consumed = yield* Ref.make(0);
    const layer = makeScheduledTaskServiceLayer({
      sql,
      decorateSecretRequests: (real) => ({
        ...real,
        consume: (ref) =>
          Ref.update(consumed, (count) => count + 1).pipe(Effect.andThen(real.consume(ref))),
      }),
    });
    yield* Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      yield* seedThread(destination, project);
      yield* seedThread(ThreadId.make("thread:archived"), project, { archivedAt });
      yield* seedThread(ThreadId.make("thread:deleted"), project, { deletedAt: archivedAt });
      yield* seedThread(ThreadId.make("thread:other-project"), otherProject);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:destination");
      const save = (
        threadId: ThreadId,
        schedule: ScheduledTaskUpsertInput["schedule"] = { type: "interval", everyMs: 60_000 },
      ) =>
        service.upsert({
          id,
          title: "Follow up",
          prompt: "Check progress",
          enabled: true,
          schedule,
          projectId: project,
          threadId,
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });

      for (const [threadId, message] of [
        ["thread:missing", "That thread no longer exists."],
        ["thread:deleted", "That thread no longer exists."],
        ["thread:archived", "That thread is archived. Unarchive it or pick another destination."],
        ["thread:other-project", "That thread belongs to a different project."],
      ] as const) {
        const refused = yield* save(ThreadId.make(threadId)).pipe(Effect.flip);
        assert.equal(refused.message, message);
      }
      assert.lengthOf((yield* service.list()).tasks, 0);

      // A rejected save must not burn a one-shot secret.
      yield* save(ThreadId.make("thread:missing"), {
        type: "webhook",
        signature: {
          header: "x-signature",
          encoding: "hex",
          prefix: "",
          secretRef: SecretRef.make("secret-ref:00000000000000000000000000000001"),
        },
      }).pipe(Effect.flip);
      assert.equal(yield* Ref.get(consumed), 0);

      yield* save(destination);
      // A task whose thread was archived later stays editable.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("seed:destination:archived"),
            type: "thread.archived",
            threadId: destination,
            occurredAt: archivedAt,
            payload: makeThread(destination, archivedAt, { projectId: project, archivedAt }),
          },
        ],
      });
      assert.equal((yield* save(destination)).task.threadId, destination);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an editor's save is refused once the fields it loaded changed elsewhere", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Runs between a worktree save's read of the task and its commit.
    let beforeCommit: Effect.Effect<unknown> = Effect.void;
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void, kick: () => Effect.void },
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () =>
          Effect.suspend(() => {
            const run = beforeCommit;
            beforeCommit = Effect.void;
            return run;
          }).pipe(Effect.as(false)),
      }),
      decorateManagedFolders: (real) => ({
        ...real,
        isScratchProject: () => Effect.succeed(false),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(ThreadId.make("thread:a"), ProjectId.make("project:test"));
      yield* seedThread(ThreadId.make("thread:b"), ProjectId.make("project:test"));
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        title: "Triage",
        prompt: "Triage new issues",
        enabled: true,
        schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3, 5] },
        projectId: ProjectId.make("project:test"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const loaded = {
        title: task.title,
        prompt: task.prompt,
        enabled: task.enabled,
        schedule: task.schedule,
      };
      const save = { ...task, requireExisting: true, prompt: "Triage and label", expected: loaded };

      // An agent pauses the task while the editor is open: the editor's save must not undo it.
      yield* service.setEnabled({ id: task.id, enabled: false });
      const refused = yield* service.upsert(save).pipe(Effect.flip);
      assert.include(refused.message, "The task changed while saving");
      const stored = (yield* service.list()).tasks.find((entry) => entry.id === task.id)!;
      assert.deepInclude(stored, { enabled: false, prompt: "Triage new issues" });

      // Saved against what is stored now, it goes through.
      yield* service.upsert({ ...save, enabled: false, expected: { ...loaded, enabled: false } });
      const saved = (yield* service.list()).tasks.find((entry) => entry.id === task.id)!;
      assert.deepInclude(saved, { enabled: false, prompt: "Triage and label" });

      // Where and how it runs is checked too.
      const bound = {
        ...task,
        threadId: ThreadId.make("thread:a"),
        threadMode: "continue",
      } as const;
      const { title, prompt, enabled, schedule, projectId, threadId, threadMode } = bound;
      const { workspaceStrategy, modelSelection } = bound;
      const edit = {
        ...bound,
        prompt: "Triage and close",
        expected: {
          title,
          prompt,
          enabled,
          schedule,
          projectId,
          threadId,
          threadMode,
          workspaceStrategy,
          modelSelection,
          gateScript: null,
        },
      } as const;
      for (const change of [
        { threadId: ThreadId.make("thread:b") },
        { threadMode: "fresh_session" },
        { projectId: ProjectId.make("project:moved") },
        { workspaceStrategy: { type: "existing_worktree", worktreePath: "/checkout" } },
        { modelSelection: { ...modelSelection, model: "gpt-5.5" } },
        { gateScript: "test -f ready" },
      ] as const) {
        yield* service.upsert({ ...bound, gateScript: null });
        const { task: changed } = yield* service.upsert({ ...bound, gateScript: null, ...change });
        const stale = yield* service.upsert(edit).pipe(Effect.flip);
        assert.include(stale.message, "changed while saving", JSON.stringify(change));
        assert.deepEqual((yield* service.list()).tasks, [changed]);
      }
      // A gate script changed between read and commit is refused at commit too.
      const gateWorktree = { type: "worktree", baseRef: "main" } as const;
      yield* service.upsert({
        ...bound,
        workspaceStrategy: gateWorktree,
        gateScript: "test -f old",
      });
      beforeCommit = service
        .upsert({ ...bound, workspaceStrategy: gateWorktree, gateScript: "test -f new" })
        .pipe(Effect.orDie);
      const racedGate = yield* service
        .upsert({
          ...edit,
          workspaceStrategy: gateWorktree,
          gateScript: null,
          expected: {
            ...edit.expected,
            workspaceStrategy: gateWorktree,
            gateScript: "test -f old",
          },
        })
        .pipe(Effect.flip);
      assert.include(racedGate.message, "changed while saving");
      assert.equal((yield* service.list()).tasks[0]?.gateScript, "test -f new");
      // Switching to a webhook clears any stored gate script so switching back never resurrects it.
      const { task: webhooked } = yield* service.upsert({
        ...bound,
        schedule: { type: "webhook", signature: null },
        gateScript: "test -f should-clear",
      });
      assert.isUndefined(webhooked.gateScript);
      const { task: timedAgain } = yield* service.upsert({
        ...bound,
        schedule: bound.schedule,
      });
      assert.isUndefined(timedAgain.gateScript);
      // Rebound after the save read the task, it is refused at commit.
      const worktree = { type: "worktree", baseRef: "main" } as const;
      yield* service.upsert({ ...bound, workspaceStrategy: worktree });
      beforeCommit = service
        .upsert({ ...bound, workspaceStrategy: worktree, threadId: ThreadId.make("thread:b") })
        .pipe(Effect.orDie);
      const raced = yield* service
        .upsert({
          ...edit,
          workspaceStrategy: worktree,
          expected: { ...edit.expected, workspaceStrategy: worktree },
        })
        .pipe(Effect.flip);
      assert.include(raced.message, "The task's thread changed while saving");
      // A move drops the thread, so one the first run binds meanwhile refuses it.
      const { task: unmoved } = yield* service.upsert({
        ...bound,
        threadId: null,
        unbindThread: true,
        workspaceStrategy: worktree,
      });
      beforeCommit = service.upsert({ ...bound, workspaceStrategy: worktree }).pipe(Effect.orDie);
      const moved = yield* service
        .upsert({
          ...edit,
          threadId: null,
          projectId: ProjectId.make("project:moved"),
          workspaceStrategy: worktree,
          expected: {
            ...edit.expected,
            threadId: unmoved.threadId,
            workspaceStrategy: worktree,
          },
        })
        .pipe(Effect.flip);
      assert.include(moved.message, "The task's thread changed while saving");
      // A thread the first run bound meanwhile is kept, so it refuses nothing.
      yield* service.upsert(bound);
      const unbound = { ...edit, threadId: null, expected: { ...edit.expected, threadId: null } };
      const { task: kept } = yield* service.upsert(unbound);
      assert.deepInclude(kept, { prompt: "Triage and close", threadId: bound.threadId });
      yield* service.upsert({ ...task, unbindThread: true, enabled: false });

      // A checked save cannot bring back a task deleted meanwhile, even without requireExisting.
      yield* service.delete({ id: task.id });
      const { requireExisting: _, ...unchecked } = save;
      const gone = yield* service
        .upsert({ ...unchecked, enabled: false, expected: { ...loaded, enabled: false } })
        .pipe(Effect.flip);
      assert.include(gone.message, "Schedule task not found");
      assert.deepEqual((yield* service.list()).tasks, []);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "exports C-3 replicas without webhook secrets, auto-disables movedFrom tasks, warns on consolidation duplicates, and gates missed catch-up on 15s reconcile timeout",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const launches = yield* Ref.make(0);
      const reconcileGateDone = yield* Deferred.make<void>();
      const reconciledFlag = yield* Ref.make(false);

      // Seed a missed scheduled task in the past (before boot).
      const pastIso = "2020-01-01T00:00:00.000Z";
      yield* insertRow(
        sql,
        {
          id: "scheduled-task:missed-before-boot",
          next: pastIso,
          enabled: 1,
          status: "never",
          scheduleJson: '{"type":"interval","everyMs":3600000}',
        },
        pastIso,
      );

      const layer = makeScheduledTaskServiceLayer({
        sql,
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(false),
          launch: (input) =>
            Ref.update(launches, (n) => n + 1).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread:launched"), input)),
            ),
        }),
      }).pipe(
        Layer.provide(
          Layer.succeed(
            ScheduledTaskService.ScheduledTaskReconcileGate,
            ScheduledTaskService.ScheduledTaskReconcileGate.of({
              awaitFirstReconcile: Deferred.await(reconcileGateDone),
              isReconciled: Ref.get(reconciledFlag),
            }),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;

        // Before 15s timeout: gate holds scheduled-tasks source, nothing launches.
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(yield* Ref.get(launches), 0);

        // At 15s timeout without reconcile: missed catch-up fire is skipped, NOT launched!
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual(yield* Ref.get(launches), 0);

        // Create a webhook task and a regular task, then export C-3 replicas.
        const { task: webhookTask } = yield* service.upsert({
          title: "CI Hook",
          prompt: "Handle hook",
          enabled: true,
          schedule: { type: "webhook" },
          projectId: ProjectId.make("project:test"),
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.isDefined(webhookTask.webhook);

        const { task: dailyTask } = yield* service.upsert(
          {
            title: "Daily Triage",
            prompt: "Triage",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            projectId: ProjectId.make("project:test"),
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            gateScript: 'test -n "$(git status --porcelain)"',
          },
          { movedFrom: { memberId: "member-other", taskId: "scheduled-task:old-1" } },
        );

        assert.isDefined(service.exportOwnedScheduleReplicas);
        assert.isDefined(service.applyRemoteScheduleReplicas);
        assert.isDefined(service.checkMemoryConsolidationDuplicates);

        const exported = yield* service.exportOwnedScheduleReplicas!({
          ownerMemberId: "member-self",
          ownerLabel: "mac-mini",
          repoScopeKeyForProject: () => "github.com/aislopware/onicode",
        });
        const exportedHook = exported.find((r) => r.taskId === webhookTask.id);
        assert.isDefined(exportedHook);
        // Never exports webhook token or secret!
        assert.isFalse("webhook" in (exportedHook as object));
        assert.isFalse("webhookToken" in (exportedHook as object));
        assert.isFalse("webhookSecret" in (exportedHook as object));
        assert.isUndefined(exportedHook?.hasGateScript);
        const exportedDaily = exported.find((r) => r.taskId === dailyTask.id);
        assert.strictEqual(exportedDaily?.hasGateScript, true);
        assert.isFalse("gateScript" in (exportedDaily as object));
        assert.deepStrictEqual(exportedDaily?.movedFrom, {
          memberId: "member-other",
          taskId: "scheduled-task:old-1",
        });

        // Receiving a remote replica with `movedFrom` targeting our local dailyTask auto-disables it!
        const applied = yield* service.applyRemoteScheduleReplicas!(
          [
            {
              ownerMemberId: "member-peer",
              ownerLabel: "MacBook Pro",
              taskId: ScheduledTaskId.make("scheduled-task:peer-successor"),
              title: "Daily Triage (Moved)",
              prompt: "Triage",
              enabled: true,
              schedule: { type: "fixed_time", timeOfDay: "09:00" },
              timeZone: "UTC",
              threadMode: "new_thread",
              hasBoundThread: false,
              nextRunAt: null,
              lastRunAt: null,
              lastRunStatus: "never",
              updatedAt: "2026-12-09T00:00:00.000Z",
              repoScopeKey: "github.com/aislopware/onicode",
              movedFrom: { memberId: "member-self", taskId: dailyTask.id },
              isMemoryConsolidation: true,
            },
          ],
          "member-self",
        );
        assert.deepStrictEqual(applied.autoDisabledTaskIds, [dailyTask.id]);
        const updatedDaily = (yield* service.list()).tasks.find((t) => t.id === dailyTask.id);
        assert.isFalse(updatedDaily?.enabled);

        // Memory consolidation duplicate check warns about peer's enabled consolidation task on same repo.
        const warnings = yield* service.checkMemoryConsolidationDuplicates!(
          "github.com/aislopware/onicode",
          "member-self",
        );
        assert.strictEqual(warnings.length, 1);
        assert.include(warnings[0]!.warning, "MacBook Pro");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a task paused while the scheduler checks for a queued run does not start", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projectId = ProjectId.make("project:test");
    const dueWork = yield* Ref.make<Effect.Effect<void> | null>(null);
    const lookupStarted = yield* Deferred.make<void>();
    const releaseLookup = yield* Deferred.make<void>();
    const runTaskFinished = yield* Deferred.make<void>();
    const sends = yield* Ref.make(0);
    const threadId = ThreadId.make("thread:paused-during-lookup");
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ScheduledTaskService.runTask") {
            Deferred.doneUnsafe(runTaskFinished, Effect.void);
          }
        };
        return span;
      },
    });
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: {
        register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
          name === "scheduled-tasks"
            ? Effect.context<R>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(dueWork, work.pipe(Effect.orDie, Effect.provideContext(context))),
                ),
              )
            : Effect.void,
        kick: () => Effect.void,
      },
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadRecords: (id, fields, filter) =>
          Deferred.succeed(lookupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLookup)),
            Effect.andThen(real.getThreadRecords(id, fields, filter)),
          ),
        sendToThread: (input) =>
          Ref.update(sends, (n) => n + 1).pipe(Effect.andThen(real.sendToThread(input))),
      }),
    });
    yield* Effect.gen(function* () {
      yield* seedThread(threadId, projectId);
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:paused-during-lookup"),
        title: "Check progress",
        prompt: "Check progress",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      yield* TestClock.adjust("61 seconds");
      const work = yield* Ref.get(dueWork);
      assert.isNotNull(work);
      yield* work!;
      yield* Deferred.await(lookupStarted);

      const paused = yield* service.setEnabled({ id: task.id, enabled: false });
      assert.isFalse(paused.task.enabled);
      assert.equal(paused.task.lastRunStatus, "never");

      yield* Deferred.succeed(releaseLookup, undefined);
      yield* Deferred.await(runTaskFinished);
      assert.equal(yield* Ref.get(sends), 0);
      const after = (yield* service.list()).tasks.find((candidate) => candidate.id === task.id);
      assert.isFalse(after?.enabled);
      assert.equal(after?.lastRunStatus, "never");
    }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "a worktree task in a plain folder that holds tracked repositories keeps its worktree",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const launched = yield* Ref.make<Array<{ readonly type: string }>>([]);
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void, kick: () => Effect.void },
        decorateLaunch: (real) => ({
          ...real,
          isNonGitProject: () => Effect.succeed(true),
          resolveClientWorkspaceStrategy: (input) =>
            Effect.succeed(
              input.workspaceStrategy.type === "worktree"
                ? {
                    ...input.workspaceStrategy,
                    baseRef: input.workspaceStrategy.baseRef ?? "HEAD",
                  }
                : input.workspaceStrategy,
            ),
          launch: (input) =>
            Ref.update(launched, (all) => [...all, input.workspaceStrategy]).pipe(
              Effect.as(makeStubLaunchResult(ThreadId.make("thread:plain-folder"), input)),
            ),
        }),
        decorateManagedFolders: (real) => ({
          ...real,
          isScratchProject: () => Effect.succeed(false),
        }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert({
          id: ScheduledTaskId.make("task:plain-folder"),
          title: "Nightly check",
          prompt: "Check the repositories.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: ProjectId.make("project:plain-folder"),
          workspaceStrategy: { type: "worktree", baseRef: "main", startFromOrigin: true },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        assert.equal(task.workspaceStrategy.type, "worktree");
        yield* service.runNow({ id: task.id });
        assert.deepEqual(
          (yield* Ref.get(launched)).map((strategy) => strategy.type),
          ["worktree"],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "keeps modelSelection independent from accountRouting and clears stale routing on instance change",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void, kick: () => Effect.void },
      });
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const taskId = ScheduledTaskId.make("task:routing-independence");
        const base: ScheduledTaskUpsertInput = {
          id: taskId,
          title: "Daily sweep",
          prompt: "Sweep",
          enabled: true,
          schedule: { type: "interval" as const, everyMs: 60_000 },
          projectId: ProjectId.make("project:test"),
          threadId: null,
          threadMode: "new_thread" as const,
          workspaceStrategy: { type: "root" as const },
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-neon",
          },
          accountRouting: {
            mode: "auto" as const,
            poolId: ProviderPoolId.make("antigravity-accounts"),
          },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };
        yield* service.upsert(base);

        // Concurrent Settings edit changes the model while MCP updates only accountRouting.
        yield* service.upsert({
          ...base,
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "gemini-4-carbon",
          },
        });
        const { task: routingEdited } = yield* service.upsert(
          {
            ...base,
            accountRouting: {
              mode: "pinned" as const,
              poolId: ProviderPoolId.make("antigravity-accounts"),
            },
          },
          { keepModelSelection: true, keepAccountRouting: false },
        );
        assert.equal(routingEdited.modelSelection.model, "gemini-4-carbon");
        assert.deepEqual(routingEdited.accountRouting, {
          mode: "pinned",
          poolId: ProviderPoolId.make("antigravity-accounts"),
        });

        // Changing to a different instanceId without supplying accountRouting clears stale routing.
        const { accountRouting: _omitted, ...withoutRouting } = base;
        const { task: switchedProvider } = yield* service.upsert({
          ...withoutRouting,
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus-5-5",
          },
        });
        assert.equal(switchedProvider.modelSelection.instanceId, "claudeAgent");
        assert.isNull(switchedProvider.accountRouting ?? null);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
