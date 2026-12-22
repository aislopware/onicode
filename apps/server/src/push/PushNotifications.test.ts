import { assert, describe, it } from "@effect/vitest";
import {
  type ApplicationProjectMetaUpdatedEvent,
  type ApplicationStoredEvent,
  AuthSessionId,
  EnvironmentId,
  EventId,
  type PushActivityRelayRequest,
  isListedThreadLineage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  type PushDeviceId,
  type PushRegisterDeviceRequest,
  RunId,
  RuntimeRequestId,
  type ServerSettings,
  ThreadId,
} from "@onicode/contracts";
import type { PushMessage } from "@onicode/contracts/pushGateway";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { toPersistenceSqlError } from "../persistence/Errors.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as PushActivityRelay from "../peer/PushActivityRelay.ts";
import * as PushDevices from "./PushDevices.ts";
import * as PushGatewayClient from "./PushGatewayClient.ts";
import * as PushNotifications from "./PushNotifications.ts";
import * as PushSigningKey from "./PushSigningKey.ts";

const THREAD = ThreadId.make("thread-1");
const PROJECT = ProjectId.make("project-1");
const SESSION = AuthSessionId.make("session-phone");
const PHONE = "device-phone-1" as PushDeviceId;
const callerOf = (sessionId: AuthSessionId): PushNotifications.PushDeviceCaller => ({
  sessionId,
  seesAllDevices: false,
  managesAllDevices: false,
});
const GATEWAY = "https://push.example.com";
const EPOCH = "1970-01-01T00:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD,
    projectId: PROJECT,
    title: "Fix the build",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(EPOCH),
    updatedAt: DateTime.makeUnsafe(EPOCH),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const approval = {
  id: RuntimeRequestId.make("request-1"),
  kind: "command",
  createdAt: DateTime.makeUnsafe(EPOCH),
} satisfies OrchestrationV2ThreadShell["pendingRuntimeRequest"];

const grant = (name: string, expiresAt = 60 * 24 * 60 * 60_000) => ({
  grant: `grant_${name}`,
  expiresAt,
});

const registration = (
  overrides: Partial<PushRegisterDeviceRequest> = {},
): PushRegisterDeviceRequest => ({
  platform: "android",
  label: "Pixel",
  gatewayUrl: GATEWAY,
  notification: grant("notification"),
  liveActivityStart: null,
  preferences: {
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
    activity: true,
  },
  ...overrides,
});

interface Delivery {
  readonly grant: string;
  readonly alert: string | undefined;
  /** The number of running agents, `null` for an ended activity, `undefined` when not sent. */
  readonly active: number | null | undefined;
}

/** A point the service stops at, once `hold` is called, until the test lets it through. */
function makeGate() {
  let held: { reached: Deferred.Deferred<void>; release: Deferred.Deferred<void> } | undefined;
  return {
    pass: Effect.suspend(() =>
      held === undefined
        ? Effect.void
        : Deferred.succeed(held.reached, undefined).pipe(
            Effect.andThen(Deferred.await(held.release)),
          ),
    ),
    hold: Effect.gen(function* () {
      held = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
      return held;
    }),
  };
}

const setup = Effect.fn(function* (options?: {
  /** `failed` is a failure that would fail again; `unreachable` one that may pass. */
  readonly outcome?: (
    delivery: Delivery,
  ) => "delivered" | "unregistered" | "failed" | "unreachable";
  readonly onDeliver?: Effect.Effect<void>;
  /** Runs after the snapshot of every thread is read and before the service sees it. */
  readonly onSnapshot?: Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  /** Runs before reading one thread's snapshot. */
  readonly onThreadRead?: (
    threadId: ThreadId,
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>;
  /** The devices a linked environment's card takes; absent when it cannot be reached. */
  readonly hubCovers?: () => ReadonlyArray<PushDeviceId> | undefined;
  readonly onRelay?: Effect.Effect<void>;
  readonly settings?: Partial<ServerSettings>;
}) {
  const deliveries: Array<Delivery> = [];
  const reports: Array<{ hub: EnvironmentId; request: PushActivityRelayRequest }> = [];
  const messages: Array<PushMessage> = [];
  let publishCount = 0;
  const threads = new Map<ThreadId, OrchestrationV2ThreadShell>([[THREAD, shell()]]);
  const projectTitles = new Map<ProjectId, string>([[PROJECT, "onicode"]]);
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent | "fail">();
  const pulls = yield* Queue.unbounded<void>();
  const projectEvents = yield* Queue.unbounded<ApplicationStoredEvent | "fail">();
  const projectPulls = yield* Queue.unbounded<void>();
  let domainSequence = 0;
  let projectSequence = 0;

  const stored = yield* Layer.build(
    PushDevices.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  );
  const storedDevices = Context.get(stored, PushDevices.PushDevices);
  const countedDevices = Layer.succeed(
    PushDevices.PushDevices,
    PushDevices.PushDevices.of({
      ...storedDevices,
      list: (nowIso) =>
        Effect.sync(() => {
          publishCount += 1;
        }).pipe(Effect.andThen(storedDevices.list(nowIso))),
    }),
  );
  const layer = PushNotifications.layer.pipe(
    Layer.provide(countedDevices),
    Layer.provide(Layer.succeedContext(stored)),
    Layer.provide(
      options?.settings === undefined
        ? Layer.empty
        : ServerSettingsModule.layerTest(options.settings),
    ),
    Layer.provide([
      ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PUSH_GATEWAY_URLS: GATEWAY } })),
      Layer.succeed(
        PushGatewayClient.PushGatewayClient,
        PushGatewayClient.PushGatewayClient.of({
          deliver: Effect.fnUntraced(function* (input) {
            const delivery: Delivery = {
              grant: input.grant,
              alert: input.message.notification?.body,
              active:
                input.message.activity === undefined
                  ? undefined
                  : (input.message.activity.state?.activeCount ?? null),
            };
            deliveries.push(delivery);
            messages.push(input.message);
            yield* options?.onDeliver ?? Effect.void;
            const outcome = options?.outcome?.(delivery) ?? "delivered";
            if (outcome === "unreachable") {
              return yield* new PushGatewayClient.PushDeliveryError({
                reason: "unreachable",
                retryable: true,
                detail: "The gateway did not answer.",
              });
            }
            if (outcome !== "failed") return outcome;
            return yield* new PushGatewayClient.PushDeliveryError({
              reason: "provider",
              retryable: false,
              detail: "The provider is down.",
            });
          }),
        }),
      ),
      Layer.succeed(
        PushActivityRelay.PushActivityRelay,
        PushActivityRelay.PushActivityRelay.of({
          report: (hub, request) =>
            Effect.suspend(() => {
              reports.push({ hub, request });
              return (options?.onRelay ?? Effect.void).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    const covered = options?.hubCovers?.();
                    return covered === undefined
                      ? Effect.fail(
                          new PushActivityRelay.PushActivityRelayError({
                            environmentId: hub,
                            reason: "unreachable",
                          }),
                        )
                      : Effect.succeed(covered);
                  }),
                ),
              );
            }),
        }),
      ),
      Layer.succeed(
        PushSigningKey.PushSigningKey,
        PushSigningKey.PushSigningKey.of({ publicKey: "A".repeat(43), sign: () => "signature" }),
      ),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("env-1"),
          label: "mac-mini",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: true },
        }),
      }),
      Layer.mock(ProjectService.ProjectService)({
        getShell: (projectId) =>
          Effect.sync(() => {
            const title = projectTitles.get(projectId);
            return title === undefined
              ? Option.none()
              : Option.some({
                  id: projectId,
                  title,
                  workspaceRoot: "/workspace",
                  defaultModelSelection: null,
                  scripts: [],
                  createdAt: EPOCH,
                  updatedAt: EPOCH,
                });
          }),
      }),
      Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({
        latestApplicationSequence: Effect.succeed(0),
        streamProjectedApplicationEvents: ({ project, filter }) =>
          Stream.fromEffectRepeat(
            Queue.offer(projectPulls, undefined).pipe(
              Effect.andThen(Queue.take(projectEvents)),
              Effect.filterOrFail(
                (next): next is ApplicationStoredEvent => next !== "fail",
                () => toPersistenceSqlError("test.projectStream")(new Error("buffer overflow")),
              ),
            ),
          ).pipe(
            Stream.filter((event) => filter?.(event) ?? true),
            Stream.map(project),
          ),
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getAgentAwarenessSnapshot: (threadId) =>
          (threadId === undefined
            ? Effect.void
            : (options?.onThreadRead?.(threadId) ?? Effect.void)
          ).pipe(
            Effect.andThen(
              Effect.sync(() => ({
                threads: [...threads.values()]
                  .filter((thread) =>
                    threadId === undefined
                      ? isListedThreadLineage(thread.lineage)
                      : thread.id === threadId,
                  )
                  .map((thread) => ({ ...thread, lastVisitedAt: thread.lastVisitedAt ?? null })),
              })),
            ),
            Effect.tap(() =>
              threadId === undefined ? (options?.onSnapshot ?? Effect.void) : Effect.void,
            ),
          ),
        listActiveShellIndex: () =>
          Effect.sync(() =>
            [...threads.values()].map((thread) => ({
              id: thread.id,
              projectId: thread.projectId,
              lineage: thread.lineage,
              settledOverride: thread.settledOverride,
              settledAt: thread.settledAt,
              pinnedAt: thread.pinnedAt,
              snoozedUntil: thread.snoozedUntil,
              mayBeLive: true,
              hasRemoteTasks: false,
            })),
          ),
        getLatestEventSequence: Effect.sync(() => domainSequence),
        streamDomainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(
            Effect.andThen(Queue.take(events)),
            Effect.filterOrFail(
              (next): next is OrchestrationV2DomainEvent => next !== "fail",
              () =>
                new Orchestrator.OrchestratorProjectionError({
                  threadId: THREAD,
                  cause: new Error("domain stream dropped"),
                }),
            ),
          ),
        ),
        streamDomainEventsFrom: () =>
          Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(
              Effect.andThen(Queue.take(events)),
              Effect.filterOrFail(
                (next): next is OrchestrationV2DomainEvent => next !== "fail",
                () =>
                  new Orchestrator.OrchestratorProjectionError({
                    threadId: THREAD,
                    cause: new Error("domain stream dropped"),
                  }),
              ),
            ),
          ),
      }),
    ]),
  );
  const sql = Context.get(stored, SqlClient.SqlClient);
  const devices = Context.get(stored, PushDevices.PushDevices);

  yield* sql`
    INSERT INTO auth_sessions (
      session_id, subject, scopes, client_device_type, issued_at, expires_at
    )
    VALUES (${SESSION}, 'owner', '[]', 'mobile', ${EPOCH}, '2100-01-01T00:00:00.000Z')
  `;

  let running = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(running, Exit.void));
  const boot = Effect.gen(function* () {
    const service = Context.get(
      yield* Layer.buildWithScope(layer, running),
      PushNotifications.PushNotifications,
    );
    yield* service.start().pipe(Scope.provide(running));
    yield* Queue.take(pulls);
    yield* Queue.take(projectPulls);
    yield* service.drain;
    return service;
  });
  let push = yield* boot;
  /** Stops the service and starts another over the same database, as a server restart does. */
  const restart = Effect.gen(function* () {
    yield* Scope.close(running, Exit.void);
    running = yield* Scope.make();
    push = yield* boot;
    return push;
  });

  /** Lets the service see a thread change without waiting for it to act. */
  const emit = Effect.fn(function* (
    overrides: Partial<OrchestrationV2ThreadShell>,
    type: OrchestrationV2DomainEvent["type"] = "run.updated",
    payload?: { readonly type: string; readonly status: string },
  ) {
    threads.set(overrides.id ?? THREAD, shell(overrides));
    // The service reads only an event's type and thread id, and a turn item's type and status.
    yield* Queue.offer(events, {
      type,
      threadId: overrides.id ?? THREAD,
      payload,
    } as unknown as OrchestrationV2DomainEvent);
    yield* Queue.take(pulls);
  });
  /** Changes a thread the way the orchestrator would, and waits for the service to act on it. */
  const change = Effect.fn(function* (
    overrides: Partial<OrchestrationV2ThreadShell>,
    type?: OrchestrationV2DomainEvent["type"],
    payload?: { readonly type: string; readonly status: string },
  ) {
    yield* emit(overrides, type, payload);
    yield* push.drain;
  });
  /** Renames a project or emits another project metadata update, waiting for the service to act. */
  const updateProjectMeta = Effect.fn(function* (input: {
    readonly projectId?: ProjectId;
    readonly title?: string;
  }) {
    const projectId = input.projectId ?? PROJECT;
    if (input.title !== undefined) projectTitles.set(projectId, input.title);
    projectSequence += 1;
    const event: ApplicationProjectMetaUpdatedEvent = {
      sequence: projectSequence,
      eventId: EventId.make(`project-event-${projectSequence}`),
      aggregateKind: "project",
      aggregateId: projectId,
      type: "project.meta-updated",
      occurredAt: EPOCH,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      payload: {
        projectId,
        ...(input.title === undefined ? {} : { title: input.title }),
        updatedAt: EPOCH,
      },
    };
    yield* Queue.offer(projectEvents, event);
    yield* Queue.take(projectPulls);
    yield* push.drain;
  });
  /** Fails the live project stream and mutates the stored title while disconnected, then awaits reconnect. */
  const failProjectStreamAndRename = Effect.fn(function* (title: string, projectId = PROJECT) {
    projectTitles.set(projectId, title);
    yield* Queue.offer(projectEvents, "fail");
    yield* TestClock.adjust("1 second");
    yield* Queue.take(projectPulls);
    yield* push.drain;
  });
  /** Mutates stored thread state directly without emitting a domain event (simulates missed/failed update). */
  const mutateWithoutEvent = (overrides: Partial<OrchestrationV2ThreadShell>) => {
    threads.set(overrides.id ?? THREAD, shell(overrides));
  };
  /** Fails and reconnects the domain stream so `reseed` is queued without waiting for the worker to drain. */
  const triggerDomainStreamReseed = Effect.gen(function* () {
    yield* Queue.offer(events, "fail");
    yield* TestClock.adjust("1 second");
    yield* Queue.take(pulls);
  });
  /** Fails the live domain stream and mutates thread state while disconnected, then awaits reconnect. */
  const failDomainStreamAndMutate = Effect.fn(function* (
    overrides: Partial<OrchestrationV2ThreadShell>,
  ) {
    threads.set(overrides.id ?? THREAD, shell(overrides));
    yield* triggerDomainStreamReseed;
    yield* push.drain;
  });
  const register = Effect.fn(function* (
    request = registration(),
    deviceId = PHONE,
    sessionId = SESSION,
  ) {
    yield* push.registerDevice({ caller: callerOf(sessionId), deviceId, request });
    yield* push.drain;
  });
  /** What was delivered since the last call. */
  const taken = () => deliveries.splice(0);

  return {
    push,
    devices,
    sql,
    emit,
    change,
    mutateWithoutEvent,
    triggerDomainStreamReseed,
    failDomainStreamAndMutate,
    updateProjectMeta,
    failProjectStreamAndRename,
    register,
    restart,
    taken,
    messages,
    reports,
    publishCount: () => publishCount,
  };
});

const finishedAt = (millis: number) => ({
  status: "completed" as const,
  latestRunCompletedAt: DateTime.makeUnsafe(millis),
});

describe("PushNotifications", () => {
  it.effect("does nothing per event until a device registers", () =>
    Effect.gen(function* () {
      const { change, register, taken, messages } = yield* setup();

      yield* change({ pendingRuntimeRequest: approval });
      assert.deepStrictEqual(taken(), []);

      // Registering shows what is already going on, and does not alert about it.
      yield* register();
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: 1 },
      ]);
      assert.include(messages[0], { deviceId: PHONE, environmentId: "env-1" });
      assert.strictEqual(messages[0]?.activity?.state?.title, "mac-mini");
    }),
  );

  it.effect("alerts an Android device on the transitions it asked for, in one message", () =>
    Effect.gen(function* () {
      let outcome: "failed" | "unreachable" | "delivered" = "delivered";
      const { push, change, register, taken, messages } = yield* setup({ outcome: () => outcome });
      assert.isFalse(yield* push.alertsOnInput);
      yield* register(
        registration({
          preferences: { ...registration().preferences, notifyOnCompletion: false },
        }),
      );
      assert.isTrue(yield* push.alertsOnInput);
      taken();

      yield* change({ pendingRuntimeRequest: approval });
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: "Approval needed · onicode", active: 1 },
      ]);
      // APNs collapses on this id and caps it at 64 bytes.
      assert.match(messages.at(-1)?.notification?.id ?? "", /^[\w-]{43}$/);

      // Nothing visible changed, so nothing is sent.
      yield* change({ pendingRuntimeRequest: approval, itemCount: 4 });
      yield* change({});
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: 1 },
      ]);

      // A finished run waits for its continuation before it counts as finished.
      yield* change(finishedAt(1_000));
      assert.deepStrictEqual(taken(), []);
      yield* TestClock.adjust("5 seconds");
      yield* push.drain;
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: 0 },
      ]);

      // Finished work leaves the phone once it is old.
      yield* TestClock.adjust("16 minutes");
      yield* push.drain;
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: null },
      ]);

      // Android drops a card two hours after its last update, so unchanged work is sent again.
      const working = [{ grant: "grant_notification", alert: undefined, active: 1 }];
      // The first one may fail, with nothing changing afterwards to send it again.
      outcome = "failed";
      yield* change({});
      assert.deepStrictEqual(taken(), working);
      outcome = "delivered";
      yield* TestClock.adjust("1 minute");
      yield* push.drain;
      assert.deepStrictEqual(taken(), working);
      yield* TestClock.adjust("49 minutes");
      yield* push.drain;
      assert.deepStrictEqual(taken(), []);
      yield* TestClock.adjust("1 minute");
      yield* push.drain;
      assert.deepStrictEqual(taken(), working);

      // So may the last one, which the keepalive left due long after the card is gone.
      const finished = [{ grant: "grant_notification", alert: undefined, active: 0 }];
      outcome = "unreachable";
      yield* Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          change({ ...finishedAt(now), updatedAt: DateTime.makeUnsafe(now) }),
        ),
      );
      yield* TestClock.adjust("5 seconds");
      yield* push.drain;
      assert.deepStrictEqual(taken(), finished);
      outcome = "delivered";
      yield* TestClock.adjust("1 minute");
      yield* push.drain;
      assert.deepStrictEqual(taken(), finished);
      // One that would fail again is not tried every minute.
      yield* change({});
      assert.deepStrictEqual(taken(), working);
      outcome = "failed";
      yield* Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          change({ ...finishedAt(now), updatedAt: DateTime.makeUnsafe(now) }),
        ),
      );
      yield* TestClock.adjust("5 seconds");
      yield* push.drain;
      assert.deepStrictEqual(taken(), finished);
      yield* TestClock.adjust("1 minute");
      yield* push.drain;
      assert.deepStrictEqual(taken(), []);
      outcome = "delivered";
      // Work that starts again is sent, though it looks like the card the phone last took.
      yield* change({});
      assert.deepStrictEqual(taken(), working);

      // A phone that asked not to hear about input, or cannot be alerted at all, does not count.
      yield* register(
        registration({ preferences: { ...registration().preferences, notifyOnInput: false } }),
      );
      assert.isFalse(yield* push.alertsOnInput);
      yield* register(registration({ notification: null }));
      assert.isFalse(yield* push.alertsOnInput);
    }),
  );

  it.effect(
    "starts one Live Activity, keeps it up with results, and updates it through its own grant",
    () =>
      Effect.gen(function* () {
        let updateOutcome: "delivered" | "unreachable" = "delivered";
        const { push, change, register, restart, taken, messages } = yield* setup({
          outcome: (delivery) => (delivery.grant === "grant_update" ? updateOutcome : "delivered"),
        });
        yield* register(
          registration({ platform: "ios", label: "iPhone", liveActivityStart: grant("start") }),
        );
        assert.deepStrictEqual(taken(), [{ grant: "grant_start", alert: undefined, active: 1 }]);

        // Until the app answers the start with an update grant, there is nothing to update.
        yield* change({ title: "Renamed" });
        assert.deepStrictEqual(taken(), []);

        yield* TestClock.adjust("1 second");
        yield* push.registerLiveActivity({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          grant: grant("update"),
        });
        yield* push.drain;
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);

        // Work that goes on unchanged is sent again before iOS calls the card out of date.
        yield* TestClock.adjust("7 minutes");
        yield* push.drain;
        assert.deepStrictEqual(taken(), []);
        // iOS may hold back an update that is not urgent, which suits one that changes no number.
        yield* change({ title: "Renamed again" });
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        assert.notProperty(messages.at(-1)?.activity, "urgent");
        // So it must not put off the keepalive, which held back would reach a card out of date.
        yield* TestClock.adjust("1 minute");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        assert.strictEqual(messages.at(-1)?.activity?.urgent, true);

        yield* TestClock.adjust("1 second");
        yield* change({ pendingRuntimeRequest: approval });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: undefined },
          { grant: "grant_update", alert: undefined, active: 1 },
        ]);
        assert.strictEqual(messages.at(-1)?.activity?.urgent, true);

        // The last update may fail, with nothing later to send it again.
        updateOutcome = "unreachable";
        const fail1At = yield* Clock.currentTimeMillis;
        yield* change({ status: "failed", latestRunCompletedAt: DateTime.makeUnsafe(fail1At) });
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Agent failed · onicode", active: undefined },
          { grant: "grant_update", alert: undefined, active: 0 },
        ]);
        updateOutcome = "delivered";
        yield* TestClock.adjust("1 minute");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 0 }]);
        // The result keeps the card up until it expires, so work that comes back updates it.
        assert.isNumber(messages.at(-1)?.activity?.expiresAt);
        yield* TestClock.adjust("1 second");
        yield* change({});
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        const fail2At = yield* Clock.currentTimeMillis;
        yield* change({ status: "failed", latestRunCompletedAt: DateTime.makeUnsafe(fail2At) });
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Agent failed · onicode", active: undefined },
          { grant: "grant_update", alert: undefined, active: 0 },
        ]);

        // Once the result expires the card ends and its grant is spent, so new work starts one.
        yield* TestClock.adjust("16 minutes");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_update", alert: undefined, active: null },
        ]);
        yield* TestClock.adjust("1 second");
        yield* change({});
        assert.deepStrictEqual(taken(), [{ grant: "grant_start", alert: undefined, active: 1 }]);

        // A restart in the middle of that work must not spend another start.
        const restarted = yield* restart;
        assert.deepStrictEqual(taken(), []);

        yield* TestClock.adjust("1 second");
        yield* restarted.registerLiveActivity({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          grant: grant("update"),
        });
        yield* restarted.drain;
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);

        // Removing the device takes its card off the phone.
        yield* restarted.unregisterDevice({ deviceId: PHONE, caller: callerOf(SESSION) });
        yield* restarted.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_update", alert: undefined, active: null },
        ]);
      }),
  );

  it.effect("tries a Live Activity start again after one that failed, not one swiped away", () =>
    Effect.gen(function* () {
      let outcome: "failed" | "delivered" | "unregistered" = "unregistered";
      const { push, change, register, taken } = yield* setup({ outcome: () => outcome });
      const started = [{ grant: "grant_start", alert: undefined, active: 1 }];
      const ios = registration({
        platform: "ios",
        label: "iPhone",
        liveActivityStart: grant("start"),
      });
      yield* register(ios);
      assert.deepStrictEqual(taken(), started);

      // A token iOS retired started nothing, so the one the app registers next gets its try.
      outcome = "failed";
      yield* register(ios);
      assert.deepStrictEqual(taken(), started);

      outcome = "delivered";
      yield* change({ title: "Renamed" });
      assert.deepStrictEqual(taken(), started);

      outcome = "unregistered";
      yield* TestClock.adjust("1 second");
      yield* push.registerLiveActivity({
        caller: callerOf(SESSION),
        deviceId: PHONE,
        grant: grant("update"),
      });
      yield* push.drain;
      assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);

      outcome = "delivered";
      yield* change({ title: "Renamed again" });
      assert.deepStrictEqual(taken(), []);

      // iOS ends a card eight hours after its start, so that start holds nothing back any more,
      // and work that goes on unchanged gets its new card without having to change first.
      yield* TestClock.adjust("484 minutes");
      yield* push.drain;
      assert.deepStrictEqual(taken(), []);
      yield* TestClock.adjust("1 minute");
      yield* push.drain;
      assert.deepStrictEqual(taken(), started);

      // A first update that fails is tried again in a minute, not when the start's hold ends.
      const updated = [{ grant: "grant_update", alert: undefined, active: 1 }];
      outcome = "failed";
      yield* TestClock.adjust("1 second");
      yield* push.registerLiveActivity({
        caller: callerOf(SESSION),
        deviceId: PHONE,
        grant: grant("update"),
      });
      yield* push.drain;
      assert.deepStrictEqual(taken(), updated);
      outcome = "delivered";
      yield* TestClock.adjust("1 minute");
      yield* push.drain;
      assert.deepStrictEqual(taken(), updated);
      // A card that reached that age has ended on the phone, whatever APNs still accepts for it.
      yield* TestClock.adjust("488 minutes");
      yield* push.drain;
      // The keepalive goes on refreshing the card until the first one past that age replaces it.
      const sent = taken();
      assert.deepStrictEqual(sent.at(-1), started[0]);
      assert.deepStrictEqual(
        sent.filter((delivery) => delivery.grant === "grant_start"),
        started,
      );

      // The app may never answer a start, as when it was closed: the next one still comes.
      yield* TestClock.adjust("485 minutes");
      yield* push.drain;
      assert.deepStrictEqual(taken(), started);
    }),
  );

  it.effect("starts a Live Activity again once it is turned back on, or the app lost it", () =>
    Effect.gen(function* () {
      const gate = makeGate();
      const { push, register, taken } = yield* setup({ onDeliver: gate.pass });
      const ios = (activity: boolean) =>
        registration({
          platform: "ios",
          label: "iPhone",
          liveActivityStart: grant("start"),
          preferences: { ...registration().preferences, activity },
        });
      const update = { caller: callerOf(SESSION), deviceId: PHONE, grant: grant("update") };
      yield* register(ios(true));
      yield* TestClock.adjust("1 second");
      yield* push.registerLiveActivity(update);
      yield* push.drain;
      taken();

      // The app ends its card when the setting goes off, so the update grant names nothing.
      yield* register(ios(false));
      assert.deepStrictEqual(taken(), []);
      const started = [{ grant: "grant_start", alert: undefined, active: 1 }];
      yield* TestClock.adjust("1 second");
      yield* register(ios(true));
      assert.deepStrictEqual(taken(), started);

      // An app update takes the card and only the app sees it go: APNs still accepts updates.
      yield* TestClock.adjust("1 second");
      yield* push.registerLiveActivity(update);
      yield* push.drain;
      const updated = [{ grant: "grant_update", alert: undefined, active: 1 }];
      assert.deepStrictEqual(taken(), updated);
      yield* TestClock.adjust("1 second");
      yield* register(ios(true));
      assert.deepStrictEqual(taken(), updated);
      yield* TestClock.adjust("1 second");
      yield* register({ ...ios(true), liveActivityLost: true });
      assert.deepStrictEqual(taken(), started);

      // A start still on its way when the setting goes off must not hold back the next one.
      yield* register(ios(false));
      yield* TestClock.adjust("1 second");
      const held = yield* gate.hold;
      const caller = callerOf(SESSION);
      yield* push.registerDevice({ caller, deviceId: PHONE, request: ios(true) });
      yield* Deferred.await(held.reached);
      yield* push.registerDevice({ caller, deviceId: PHONE, request: ios(false) });
      yield* Deferred.succeed(held.release, undefined);
      yield* push.drain;
      assert.deepStrictEqual(taken(), started);
      yield* TestClock.adjust("1 second");
      yield* register(ios(true));
      assert.deepStrictEqual(taken(), started);
    }),
  );

  it.effect(
    "hands its agents to the card a device chose, and shows them itself when it cannot",
    () =>
      Effect.gen(function* () {
        let covers: ReadonlyArray<PushDeviceId> | undefined = [PHONE];
        const { change, register, taken, reports } = yield* setup({ hubCovers: () => covers });
        const hub = EnvironmentId.make("env-hub");
        yield* register(
          registration({ preferences: { ...registration().preferences, activityHub: hub } }),
        );
        // Its own card waits for the answer, and then has nothing to show.
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: null },
        ]);
        assert.strictEqual(reports[0]?.hub, hub);
        assert.deepStrictEqual(reports[0]?.request.deviceIds, [PHONE]);
        assert.deepStrictEqual(
          reports[0]?.request.threads.map((thread) => [thread.threadId, thread.phase]),
          [[THREAD, "running"]],
        );

        // Steps of the same work are not news to the card that shows it.
        yield* change({ itemCount: 3 });
        assert.strictEqual(reports.length, 1);

        // A card that cannot be reached leaves the work to this environment's own.
        covers = undefined;
        yield* change({ title: "Fix the tests" });
        assert.strictEqual(reports.length, 2);
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: 1 },
        ]);

        // Alerts are always this environment's own.
        covers = [PHONE];
        yield* change({ title: "Fix the tests", pendingRuntimeRequest: approval });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: null },
        ]);
      }),
  );

  it.effect("shows a linked environment's agents on its card until that one goes quiet", () =>
    Effect.gen(function* () {
      const { push, register, taken, messages } = yield* setup();
      const here = EnvironmentId.make("env-1");
      yield* register(
        registration({ preferences: { ...registration().preferences, activityHub: here } }),
      );
      taken();
      const linked = EnvironmentId.make("env-laptop");
      const thread = {
        environmentId: linked,
        threadId: ThreadId.make("laptop-thread"),
        projectTitle: "site",
        threadTitle: "Ship it",
        phase: "running" as const,
        headline: "Working",
        modelTitle: "Claude",
        updatedAt: EPOCH,
        deepLink: "/threads/env-laptop/laptop-thread",
      };
      const covered = yield* push.acceptRelay({
        sender: AuthSessionId.make("session-laptop-link"),
        request: {
          label: "MacBook Pro",
          deviceIds: [PHONE, "device-elsewhere-1" as PushDeviceId],
          threads: [thread],
        },
      });
      // Only a device that chose this card is shown another environment's agents.
      assert.deepStrictEqual(covered, [PHONE]);
      yield* push.drain;
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: 2 },
      ]);
      const state = messages.at(-1)?.activity?.state;
      assert.strictEqual(state?.title, "mac-mini · MacBook Pro");
      assert.includeMembers(state?.activities.map((row) => row.deepLink) ?? [], [
        "/threads/env-laptop/laptop-thread",
      ]);

      // A linked environment that stops reporting, as a laptop asleep, leaves the card.
      yield* TestClock.adjust("11 minutes");
      yield* push.drain;
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: 1 },
      ]);
      assert.strictEqual(messages.at(-1)?.activity?.state?.title, "mac-mini");
    }),
  );

  it.effect("publishes the activity once for threads that change together", () =>
    Effect.gen(function* () {
      const gate = makeGate();
      const { push, emit, register, taken } = yield* setup({ onDeliver: gate.pass });
      yield* register();
      taken();

      const held = yield* gate.hold;
      yield* emit({ pendingRuntimeRequest: approval });
      yield* Deferred.await(held.reached);
      yield* emit({ id: ThreadId.make("thread-2") });
      yield* emit({ id: ThreadId.make("thread-3") });
      yield* Deferred.succeed(held.release, undefined);
      yield* push.drain;

      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: "Approval needed · onicode", active: 1 },
        { grant: "grant_notification", alert: undefined, active: 3 },
      ]);
    }),
  );

  it.effect("acts on a change that lands while the first registration reads the threads", () =>
    Effect.gen(function* () {
      const gate = makeGate();
      const { push, emit, taken } = yield* setup({ onSnapshot: gate.pass });

      const held = yield* gate.hold;
      yield* push.registerDevice({
        caller: callerOf(SESSION),
        deviceId: PHONE,
        request: registration(),
      });
      yield* Deferred.await(held.reached);
      yield* emit({ pendingRuntimeRequest: approval });
      yield* Deferred.succeed(held.release, undefined);
      yield* push.drain;

      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: 1 },
        { grant: "grant_notification", alert: "Approval needed · onicode", active: 1 },
      ]);
    }),
  );

  it.effect("shows a card only a person can answer, a subagent's on the thread above it", () =>
    Effect.gen(function* () {
      const { change, register, restart, taken } = yield* setup();
      yield* register();
      taken();
      const card = { ...approval, kind: "user_input", userOnly: true } as const;
      const waiting = { type: "secret_request", status: "waiting" };
      const input = [
        { grant: "grant_notification", alert: "Waiting for input · onicode", active: 1 },
      ];
      const working = [{ grant: "grant_notification", alert: undefined, active: 1 }];

      // A card is a turn item: no runtime request says that it opened or closed.
      yield* change({ pendingRuntimeRequest: card }, "turn-item.updated", waiting);
      assert.deepStrictEqual(taken(), input);
      yield* change({}, "turn-item.updated", { type: "secret_request", status: "completed" });
      assert.deepStrictEqual(taken(), working);

      const subagent = {
        id: ThreadId.make("thread-child"),
        title: "Child",
        lineage: { rootThreadId: THREAD, parentThreadId: THREAD, relationshipToParent: "subagent" },
        creationSource: "server",
        activityRunStatus: "running",
      } satisfies Partial<OrchestrationV2ThreadShell>;
      yield* change({ ...subagent, pendingRuntimeRequest: card }, "turn-item.updated", waiting);
      assert.deepStrictEqual(taken(), input);

      // A restart reads what a subagent already asks, so its answer still clears the row.
      yield* restart;
      assert.deepStrictEqual(taken(), working);
      yield* change(subagent);
      assert.deepStrictEqual(taken(), working);
    }),
  );

  it.effect("alerts about a thread that settles as it finishes, not one snoozed as it does", () =>
    Effect.gen(function* () {
      const { push, change, register, taken } = yield* setup();
      yield* register();
      taken();

      yield* change({ ...finishedAt(0), settledOverride: "settled" });
      yield* TestClock.adjust("5 seconds");
      yield* push.drain;
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: "Agent finished · onicode", active: null },
      ]);

      // A completion that lands while snoozed stays silent and off the card after the wake too.
      const snoozed = {
        snoozedAt: DateTime.makeUnsafe(6_000),
        snoozedUntil: DateTime.makeUnsafe(60_000),
      };
      yield* change(snoozed);
      taken();
      yield* change({ ...snoozed, ...finishedAt(10_000) });
      yield* TestClock.adjust("5 seconds");
      yield* push.drain;
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: null },
      ]);
      yield* TestClock.adjust("1 minute");
      yield* change({ ...snoozed, ...finishedAt(10_000) }, "thread.metadata-updated");
      assert.deepStrictEqual(taken(), []);
    }),
  );

  it.effect(
    "drops finished work once someone opens it, and does not alert someone who watched it finish",
    () =>
      Effect.gen(function* () {
        const { push, change, register, taken } = yield* setup();
        yield* register();
        taken();

        yield* change(finishedAt(0));
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Agent finished · onicode", active: 0 },
        ]);
        yield* change(
          { ...finishedAt(0), lastVisitedAt: DateTime.makeUnsafe(0) },
          "thread.visit-recorded",
        );
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: null },
        ]);
        // Marking it unread brings the result back, and is not news a second time.
        yield* change(finishedAt(0), "thread.marked-unread");
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: 0 },
        ]);

        // A thread open on another screen is seen the moment it finishes: the person is there.
        yield* change({});
        taken();
        yield* change({ ...finishedAt(5_000), lastVisitedAt: DateTime.makeUnsafe(5_000) });
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: null },
        ]);
      }),
  );

  it.effect("forgets a grant the provider no longer knows, and a device whose session ended", () =>
    Effect.gen(function* () {
      const { push, devices, sql, change, register, taken } = yield* setup({
        outcome: (delivery) => (delivery.alert === undefined ? "delivered" : "unregistered"),
      });
      yield* register();
      yield* change({ pendingRuntimeRequest: approval });
      taken();

      const [device] = yield* push.listDevices(callerOf(SESSION));
      assert.include(device, {
        alerts: false,
        current: true,
        lastFailure: "The device no longer accepts pushes.",
      });
      yield* change({});
      yield* change({ pendingRuntimeRequest: approval });
      assert.deepStrictEqual(taken(), []);

      yield* register();
      taken();
      yield* sql`UPDATE auth_sessions SET revoked_at = ${EPOCH} WHERE session_id = ${SESSION}`;
      yield* change({});
      assert.deepStrictEqual(taken(), []);
      const manager = { ...callerOf(SESSION), seesAllDevices: true, managesAllDevices: true };
      assert.deepStrictEqual(yield* push.listDevices(manager), []);
      assert.strictEqual(
        (yield* Effect.flip(push.sendTest({ deviceId: PHONE, caller: manager })))._tag,
        "PushDeviceNotFoundError",
      );
      assert.deepStrictEqual(taken(), []);

      // The same phone can pair again: a dead session's device is nobody's.
      const again = AuthSessionId.make("session-again");
      yield* sql`
        INSERT INTO auth_sessions (
          session_id, subject, scopes, client_device_type, issued_at, expires_at
        )
        VALUES (${again}, 'owner', '[]', 'mobile', ${EPOCH}, '2100-01-01T00:00:00.000Z')
      `;
      yield* register(registration(), PHONE, again);
      assert.strictEqual((yield* push.listDevices(callerOf(again)))[0]?.current, true);

      yield* sql`UPDATE auth_sessions SET revoked_at = ${EPOCH} WHERE session_id = ${again}`;
      yield* devices.prune(EPOCH);
      assert.deepStrictEqual(yield* sql`SELECT device_id FROM push_devices`, []);
    }),
  );

  it.effect("registers only through an allowed gateway and guards other sessions' devices", () =>
    Effect.gen(function* () {
      const { push, register, taken } = yield* setup();
      const owner = callerOf(SESSION);
      const stranger = callerOf(AuthSessionId.make("session-other"));
      const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
        Effect.flip(effect).pipe(Effect.map((error) => error._tag));

      assert.strictEqual(
        yield* tagOf(
          push.registerDevice({
            caller: owner,
            deviceId: PHONE,
            request: registration({ gatewayUrl: "https://other.example.com" }),
          }),
        ),
        "PushGatewayNotAllowedError",
      );
      assert.strictEqual(
        yield* tagOf(
          push.registerLiveActivity({ caller: owner, deviceId: PHONE, grant: grant("update") }),
        ),
        "PushDeviceNotFoundError",
      );

      yield* register();
      taken();
      assert.deepStrictEqual(yield* push.listDevices(stranger), []);
      // Registering over someone's device would silence it.
      assert.strictEqual(
        yield* tagOf(
          push.registerDevice({ caller: stranger, deviceId: PHONE, request: registration() }),
        ),
        "PushDeviceNotOwnedError",
      );
      assert.strictEqual(
        yield* tagOf(
          push.registerLiveActivity({ caller: stranger, deviceId: PHONE, grant: grant("update") }),
        ),
        "PushDeviceNotOwnedError",
      );
      assert.strictEqual(
        yield* tagOf(push.unregisterDevice({ deviceId: PHONE, caller: stranger })),
        "PushDeviceNotOwnedError",
      );
      assert.strictEqual(
        yield* tagOf(push.sendTest({ deviceId: PHONE, caller: stranger })),
        "PushDeviceNotOwnedError",
      );
      assert.deepStrictEqual(yield* push.sendTest({ deviceId: PHONE, caller: owner }), {
        outcome: "delivered",
      });
      assert.deepStrictEqual(taken(), [
        {
          grant: "grant_notification",
          alert: "Notifications from mac-mini are working.",
          active: undefined,
        },
      ]);

      yield* push.unregisterDevice({
        deviceId: PHONE,
        caller: { ...stranger, managesAllDevices: true },
      });
      yield* push.drain;
      assert.deepStrictEqual(taken(), [
        { grant: "grant_notification", alert: undefined, active: null },
      ]);
      assert.deepStrictEqual(yield* push.listDevices(owner), []);
      assert.strictEqual(
        yield* tagOf(push.sendTest({ deviceId: PHONE, caller: owner })),
        "PushDeviceNotFoundError",
      );
    }),
  );

  it.effect(
    "paces same-second iOS Live Activity updates to the next second with monotonic timestamps and urgent phase changes",
    () =>
      Effect.gen(function* () {
        const { push, change, register, taken, messages } = yield* setup();
        yield* register(
          registration({ platform: "ios", label: "iPhone", liveActivityStart: grant("start") }),
        );
        assert.deepStrictEqual(taken(), [{ grant: "grant_start", alert: undefined, active: 1 }]);
        const startTs = messages.at(-1)?.activity?.timestampSeconds;
        assert.strictEqual(startTs, 0);

        // Registering the update grant and transitioning within the same second coalesces into one push at t+1s.
        yield* push.registerLiveActivity({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          grant: grant("update"),
        });
        yield* push.drain;
        assert.deepStrictEqual(taken(), []);

        yield* change({ status: "starting" });
        yield* change({ status: "running", pendingRuntimeRequest: approval });
        // The alert goes out immediately; the Live Activity waits for the next integer second.
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: undefined },
        ]);

        yield* TestClock.adjust("1 second");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        const updateMsg = messages.at(-1);
        assert.strictEqual(updateMsg?.activity?.urgent, true);
        assert.isAbove(updateMsg?.activity?.timestampSeconds ?? -1, startTs!);
        assert.strictEqual(
          updateMsg?.activity?.state?.activities[0]?.phase,
          "waiting_for_approval",
        );

        // Connecting -> Working is also urgent (not starved at APNs priority 5).
        yield* TestClock.adjust("1 second");
        yield* change({ status: "starting", pendingRuntimeRequest: null });
        taken();
        yield* TestClock.adjust("1 second");
        yield* change({ status: "running", pendingRuntimeRequest: null });
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        assert.strictEqual(messages.at(-1)?.activity?.urgent, true);
      }),
  );

  it.effect(
    "retries failed empty relay clears, truncates oversized relayed fields, and separates same-label peers",
    () =>
      Effect.gen(function* () {
        let covers: ReadonlyArray<PushDeviceId> | undefined = [PHONE];
        const { push, change, register, taken, messages, reports } = yield* setup({
          hubCovers: () => covers,
        });
        const hub = EnvironmentId.make("env-hub");
        const longTitle = "x".repeat(700);
        yield* change({ title: longTitle });
        yield* register(
          registration({ preferences: { ...registration().preferences, activityHub: hub } }),
        );
        taken();
        assert.strictEqual(reports.length, 1);
        assert.isAtMost(reports[0]!.request.threads[0]!.threadTitle.length, 512);

        // When the peer's last thread clears and the relay fails transiently, it must retry clearing the hub.
        covers = undefined;
        yield* change({ status: "interrupted" });
        assert.strictEqual(reports.length, 2);
        assert.deepStrictEqual(reports[1]!.request.threads, []);

        covers = [PHONE];
        yield* TestClock.adjust("1 minute");
        yield* push.drain;
        assert.strictEqual(reports.length, 3);
        assert.deepStrictEqual(reports[2]!.request.threads, []);

        // Two linked peers sharing the same label must not collide in the hub's merged cache.
        const here = EnvironmentId.make("env-1");
        yield* register(
          registration({ preferences: { ...registration().preferences, activityHub: here } }),
        );
        taken();
        const relayedThread = (env: string, tid: string) => ({
          environmentId: EnvironmentId.make(env),
          threadId: ThreadId.make(tid),
          projectTitle: "proj",
          threadTitle: `Work on ${env}`,
          phase: "running" as const,
          headline: "Working",
          modelTitle: "Claude",
          updatedAt: EPOCH,
          deepLink: `/threads/${env}/${tid}`,
        });
        const phone2 = "device-phone-2" as PushDeviceId;
        yield* register(
          registration({ preferences: { ...registration().preferences, activityHub: here } }),
          phone2,
        );
        taken();
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-peer-a"),
          request: {
            label: "MacBook Pro",
            deviceIds: [PHONE],
            threads: [relayedThread("env-a", "thread-a")],
          },
        });
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-peer-b"),
          request: {
            label: "MacBook Pro",
            deviceIds: [phone2],
            threads: [relayedThread("env-b", "thread-b")],
          },
        });
        yield* push.drain;
        const phone1Msg = [...messages].reverse().find((m) => m.deviceId === PHONE);
        const phone2Msg = [...messages].reverse().find((m) => m.deviceId === phone2);
        assert.strictEqual(phone1Msg?.activity?.state?.activities[0]?.threadId, "thread-a");
        assert.strictEqual(phone2Msg?.activity?.state?.activities[0]?.threadId, "thread-b");
      }),
  );

  it.effect(
    "clears outlived update grants even during lingering results and serializes registerLiveActivity",
    () =>
      Effect.gen(function* () {
        const { push, devices, change, register, taken } = yield* setup();
        const ios = registration({
          platform: "ios",
          label: "iPhone",
          liveActivityStart: grant("start"),
        });
        yield* register(ios);
        taken();
        yield* TestClock.adjust("1 second");
        yield* push.registerLiveActivity({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          grant: grant("update"),
        });
        yield* push.drain;
        taken();

        // Advance right before 8h05m and transition to a lingering failed result.
        yield* TestClock.adjust("484 minutes");
        yield* push.drain;
        taken();
        const failAt = yield* Clock.currentTimeMillis;
        yield* change({ status: "failed", latestRunCompletedAt: DateTime.makeUnsafe(failAt) });
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        taken();

        // Crossing 8h05m while lingering must clear the dead update grant too (even when !working)
        // so next work starts fresh instead of pushing to a dead 8h-old grant for 4 more hours.
        yield* TestClock.adjust("2 minutes");
        const failAt2 = yield* Clock.currentTimeMillis;
        yield* change({
          id: ThreadId.make("thread-other"),
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe(failAt2),
          updatedAt: DateTime.makeUnsafe(failAt2),
        });
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        taken();
        yield* change({ status: "running", latestRunCompletedAt: null });
        assert.deepStrictEqual(taken(), [{ grant: "grant_start", alert: undefined, active: 1 }]);

        // Queuing registerDevice(noCard: true) followed by registerLiveActivity must keep the new grant
        // and initialize liveActivityStartedAt so the 8h outlived bound remains active.
        yield* TestClock.adjust("1 second");
        yield* push.registerDevice({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          request: { ...ios, liveActivityLost: true },
        });
        yield* push.registerLiveActivity({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          grant: grant("update_fresh"),
        });
        yield* push.drain;
        const stored = yield* devices.get({ deviceId: PHONE, now: EPOCH });
        assert.strictEqual(stored._tag, "Some");
        if (stored._tag === "Some") {
          assert.strictEqual(stored.value.liveActivityUpdateGrant, "grant_update_fresh");
          assert.isNumber(stored.value.liveActivityStartedAt);
        }
      }),
  );

  it.effect(
    "tracks PR-watch sync, background-work cancellation, immediate interrupt/archive, earliest finished expiry, and fast re-completions",
    () =>
      Effect.gen(function* () {
        const { push, change, register, taken, messages } = yield* setup();
        yield* register();
        taken();

        // PR watch keeps a completed run "running"; thread.pull-request-synced ending the watch must drop it to Done.
        const now0 = yield* Clock.currentTimeMillis;
        yield* change({
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe(now0),
          pendingBackgroundTasks: [{ taskId: "pr-1", kind: "monitor", awaited: true }],
        });
        taken();
        yield* change(
          {
            status: "completed",
            latestRunCompletedAt: DateTime.makeUnsafe(now0),
            pendingBackgroundTasks: [],
          },
          "thread.pull-request-synced",
        );
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Agent finished · onicode", active: 0 },
        ]);

        // Starting a background command on a completed thread transitions it back to Working.
        yield* change(
          {
            status: "completed",
            latestRunCompletedAt: DateTime.makeUnsafe(now0),
            pendingBackgroundTasks: [{ taskId: "cmd-1", kind: "command", awaited: true }],
          },
          "turn-item.updated",
          { type: "command_execution", status: "running" },
        );
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: 1 },
        ]);

        // Interrupting or stop-requesting a live thread clears it immediately (no 5s confirm delay).
        yield* change({ status: "interrupted", pendingBackgroundTasks: [] });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: null },
        ]);

        // Earliest finished row expires at +15m even while another thread stays running.
        const t1 = yield* Clock.currentTimeMillis;
        const thread2 = ThreadId.make("thread-2");
        yield* change({
          id: THREAD,
          status: "completed",
          latestRunId: "run-1" as never,
          latestRunCompletedAt: DateTime.makeUnsafe(t1),
          updatedAt: DateTime.makeUnsafe(t1),
        });
        yield* change({ id: thread2, status: "running" });
        taken();
        assert.strictEqual(messages.at(-1)?.activity?.state?.doneCount, 1);

        // Late updatedAt bump on the same completed run neither re-alerts nor extends its 15m expiry.
        yield* TestClock.adjust("5 minutes");
        const tMid = yield* Clock.currentTimeMillis;
        yield* change({
          id: THREAD,
          status: "completed",
          latestRunId: "run-1" as never,
          latestRunCompletedAt: DateTime.makeUnsafe(t1),
          updatedAt: DateTime.makeUnsafe(tMid),
        });
        assert.deepStrictEqual(taken(), []);

        yield* TestClock.adjust("10 minutes");
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: 1 },
        ]);
        assert.strictEqual(messages.at(-1)?.activity?.state?.doneCount, 0);

        // Metadata edit on the expired completed thread (updatedAt unchanged in ProjectionStore) must not resurrect it.
        const t2 = yield* Clock.currentTimeMillis;
        yield* change(
          {
            id: THREAD,
            title: "Renamed hours later",
            status: "completed",
            latestRunId: "run-1" as never,
            latestRunCompletedAt: DateTime.makeUnsafe(t1),
            updatedAt: DateTime.makeUnsafe(t1),
          },
          "thread.metadata-updated",
        );
        assert.deepStrictEqual(taken(), []);

        // Fast second run coalesced directly to completed (new latestRunId) still alerts and shows.
        yield* change({
          id: THREAD,
          status: "completed",
          latestRunId: "run-2" as never,
          latestRunCompletedAt: DateTime.makeUnsafe(t2),
          updatedAt: DateTime.makeUnsafe(t2),
        });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Agent finished · onicode", active: 1 },
        ]);
        assert.strictEqual(messages.at(-1)?.activity?.state?.doneCount, 1);
      }),
  );

  it.effect(
    "keeps unacked liveActivityStartedAt across 15m expiry and coalesces Android terminal alert with activity",
    () =>
      Effect.gen(function* () {
        const gate = makeGate();
        const { push, emit, change, register, taken } = yield* setup({ onDeliver: gate.pass });
        // H4: unacked iOS start does not re-start a duplicate card after 15m expiry while card may remain on screen.
        yield* register(
          registration({ platform: "ios", label: "iPhone", liveActivityStart: grant("start") }),
        );
        assert.deepStrictEqual(taken(), [{ grant: "grant_start", alert: undefined, active: 1 }]);
        const now0 = yield* Clock.currentTimeMillis;
        yield* change({
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe(now0),
          updatedAt: DateTime.makeUnsafe(now0),
        });
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        taken();
        yield* TestClock.adjust("16 minutes");
        yield* push.drain;
        taken();
        yield* change({ status: "running", latestRunCompletedAt: null });
        assert.deepStrictEqual(taken(), []);

        // M2: Android terminal alert queued alongside another thread event delivers alert + activity together.
        const android = "device-android-2" as PushDeviceId;
        yield* register(registration({ platform: "android" }), android);
        taken();
        const held = yield* gate.hold;
        yield* emit({ title: "Trigger pause" });
        yield* Deferred.await(held.reached);
        const now1 = yield* Clock.currentTimeMillis;
        yield* emit({
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe(now1),
          updatedAt: DateTime.makeUnsafe(now1),
        });
        yield* emit({ id: ThreadId.make("thread-bg"), status: "idle" });
        yield* Deferred.succeed(held.release, undefined);
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        const androidDeliveries = taken().filter((d) => d.grant === "grant_notification");
        // Final delivery combines the failure alert and the updated activity state in one FCM push.
        assert.deepStrictEqual(androidDeliveries.at(-1), {
          grant: "grant_notification",
          alert: "Agent failed · onicode",
          active: 0,
        });
      }),
  );

  it.effect(
    "alerts on back-to-back approvals/subagent requests, suppresses seen failures during grace, and checks grant expiry in listDevices",
    () =>
      Effect.gen(function* () {
        const { push, change, register, taken, messages } = yield* setup();
        yield* register(
          registration({
            notification: grant("notification", 60_000),
          }),
        );
        taken();

        // N-H1: back-to-back approvals with distinct request IDs both emit alerts with distinct alert IDs.
        yield* change({ pendingRuntimeRequest: approval });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: 1 },
        ]);
        const alert1Id = messages.at(-1)?.notification?.id;

        // Same request id does not duplicate.
        yield* change({ pendingRuntimeRequest: approval, itemCount: 5 });
        assert.deepStrictEqual(taken(), []);

        // Second approval with a new request id alerts even without returning to running in between.
        const approval2 = { ...approval, id: RuntimeRequestId.make("request-2") };
        yield* change({ pendingRuntimeRequest: approval2 });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: undefined },
        ]);
        const alert2Id = messages.at(-1)?.notification?.id;
        assert.notStrictEqual(alert2Id, alert1Id);

        // Subagent back-to-back approvals also emit distinct alerts.
        yield* change({ pendingRuntimeRequest: null });
        taken();
        const sub = {
          id: ThreadId.make("thread-sub"),
          title: "Sub",
          lineage: {
            rootThreadId: THREAD,
            parentThreadId: THREAD,
            relationshipToParent: "subagent",
          },
          creationSource: "server",
          activityRunStatus: "running",
        } satisfies Partial<OrchestrationV2ThreadShell>;
        yield* change({ ...sub, pendingRuntimeRequest: approval });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: 1 },
        ]);
        yield* change({ ...sub, pendingRuntimeRequest: approval2 });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: undefined },
        ]);
        yield* change({ ...sub, pendingRuntimeRequest: null });
        taken();

        // Back-to-back needsUserAction background tasks on own thread & subagent emit distinct alerts.
        yield* change({
          pendingBackgroundTasks: [
            { taskId: "bg-1", kind: "background_task", needsUserAction: true },
          ],
        });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Waiting for input · onicode", active: 1 },
        ]);
        const bgAlert1 = messages.at(-1)?.notification?.id;
        yield* change({
          pendingBackgroundTasks: [
            { taskId: "bg-2", kind: "background_task", needsUserAction: true },
          ],
        });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Waiting for input · onicode", active: undefined },
        ]);
        assert.notStrictEqual(messages.at(-1)?.notification?.id, bgAlert1);
        yield* change({ pendingBackgroundTasks: [] });
        taken();

        yield* change({
          ...sub,
          pendingBackgroundTasks: [
            { taskId: "sub-bg-1", kind: "background_task", needsUserAction: true },
          ],
        });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Waiting for input · onicode", active: 1 },
        ]);
        const subBgAlert1 = messages.at(-1)?.notification?.id;
        yield* change({
          ...sub,
          pendingBackgroundTasks: [
            { taskId: "sub-bg-2", kind: "background_task", needsUserAction: true },
          ],
        });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Waiting for input · onicode", active: undefined },
        ]);
        assert.notStrictEqual(messages.at(-1)?.notification?.id, subBgAlert1);
        yield* change({ ...sub, pendingBackgroundTasks: [] });
        taken();

        // N-H2: failure seen by a watching client during the 2s grace suppresses the alert.
        const failAt = yield* Clock.currentTimeMillis;
        yield* change({ status: "failed", latestRunCompletedAt: DateTime.makeUnsafe(failAt) });
        assert.deepStrictEqual(taken(), []);
        yield* change(
          {
            status: "failed",
            latestRunCompletedAt: DateTime.makeUnsafe(failAt),
            lastVisitedAt: DateTime.makeUnsafe(failAt),
          },
          "thread.visit-recorded",
        );
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: null },
        ]);

        // N-L1: listDevices reports alerts: false once notificationGrant has expired.
        const [beforeExpiry] = yield* push.listDevices(callerOf(SESSION));
        assert.isTrue(beforeExpiry?.alerts);
        yield* TestClock.adjust("2 minutes");
        const [afterExpiry] = yield* push.listDevices(callerOf(SESSION));
        assert.isFalse(afterExpiry?.alerts);
      }),
  );

  it.effect(
    "clears iOS paceDueAt on same-second reversion, pending peer-hub relay, and overdue keepalive pacing without spinning",
    () =>
      Effect.gen(function* () {
        const relayGate = makeGate();
        let covers: ReadonlyArray<PushDeviceId> | undefined = [PHONE];
        const { push, change, register, taken, messages, publishCount } = yield* setup({
          hubCovers: () => covers,
          onRelay: relayGate.pass,
        });
        yield* register(
          registration({
            platform: "ios",
            label: "iPhone",
            liveActivityStart: grant("start"),
          }),
        );
        yield* push.registerLiveActivity({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          grant: grant("update"),
        });
        yield* TestClock.adjust("1 second");
        yield* push.drain;
        taken();

        // Case (a): t=2s sends active: 1, same-second active: 2 arms paceDueAt, then same-second reversion back to active: 1 clears paceDueAt.
        yield* TestClock.adjust("1 second");
        const secondThread = ThreadId.make("thread-2");
        yield* change({ status: "running", title: "Thread 1" });
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        yield* change({ id: secondThread, status: "running", title: "Thread 2" });
        assert.deepStrictEqual(taken(), []);
        yield* change({
          id: secondThread,
          status: "interrupted",
          archivedAt: DateTime.makeUnsafe(0),
        });
        assert.deepStrictEqual(taken(), []);
        const countBeforeRevert = publishCount();
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.strictEqual(publishCount(), countBeforeRevert);
        assert.deepStrictEqual(taken(), []);

        // Case (c): overdue keepalive landing in the same second as a non-urgent rename defers cleanly to the next second.
        yield* TestClock.adjust("500 millis");
        yield* change({ status: "running", title: "Thread 1", pendingRuntimeRequest: approval });
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Approval needed · onicode", active: undefined },
          { grant: "grant_update", alert: undefined, active: 1 },
        ]);
        // Wait 7m 59.6s (same second as the 8m keepalive) and send a non-urgent title rename.
        yield* TestClock.adjust("479600 millis");
        yield* change({ status: "running", title: "Renamed 1", pendingRuntimeRequest: approval });
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        assert.isUndefined(messages.at(-1)?.activity?.urgent);
        const countBeforeKeepalive = publishCount();
        yield* TestClock.adjust("1 second");
        yield* push.drain;
        assert.isBelow(publishCount() - countBeforeKeepalive, 5);
        assert.deepStrictEqual(taken(), [{ grant: "grant_update", alert: undefined, active: 1 }]);
        assert.isTrue(messages.at(-1)?.activity?.urgent);

        // Case (b): switching to a peer hub whose first relay is in-flight clears paceDueAt instead of spinning while covered === null.
        const held = yield* relayGate.hold;
        yield* change({
          id: secondThread,
          status: "running",
          title: "Thread 2 again",
          archivedAt: null,
        });
        assert.deepStrictEqual(taken(), []);
        yield* push.registerDevice({
          caller: callerOf(SESSION),
          deviceId: PHONE,
          request: registration({
            platform: "ios",
            label: "iPhone",
            liveActivityStart: grant("start"),
            preferences: {
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
              activity: true,
              activityHub: EnvironmentId.make("env-hub"),
            },
          }),
        });
        yield* Deferred.await(held.reached);
        const countWhilePending = publishCount();
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual(publishCount(), countWhilePending);
        covers = [PHONE];
        yield* Deferred.succeed(held.release, undefined);
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_update", alert: undefined, active: null },
        ]);
      }),
  );

  it.effect(
    "clears stale relay hub.retryAt when state reverts to last-accepted payload before backoff expires",
    () =>
      Effect.gen(function* () {
        let covers: ReadonlyArray<PushDeviceId> | undefined = [PHONE];
        const { push, change, register, reports, publishCount } = yield* setup({
          hubCovers: () => covers,
        });
        yield* register(
          registration({
            preferences: {
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
              activity: true,
              activityHub: EnvironmentId.make("env-hub"),
            },
          }),
        );
        // Initial report for Thread 1 succeeds (hub.sent = X).
        yield* change({ status: "running", title: "Thread 1" });
        const reportsAfterSuccess = reports.length;
        assert.isAbove(reportsAfterSuccess, 0);

        // Second thread fails to report (hub.attemptedSent = Y, hub.retryAt = now + 15s, hub.sent stays X).
        covers = undefined;
        const secondThread = ThreadId.make("thread-2");
        yield* change({ id: secondThread, status: "running", title: "Thread 2" });
        assert.strictEqual(reports.length, reportsAfterSuccess + 1);

        // Before backoff elapses, Thread 2 stops so state reverts to X (matching hub.sent).
        yield* TestClock.adjust("5 seconds");
        yield* change({
          id: secondThread,
          status: "interrupted",
          archivedAt: DateTime.makeUnsafe(5_000),
        });
        const countBeforeBackoff = publishCount();
        const reportsBeforeBackoff = reports.length;

        // Passing the old retryAt deadline must neither spin nor re-send the already-accepted payload.
        yield* TestClock.adjust("30 seconds");
        yield* push.drain;
        assert.strictEqual(publishCount(), countBeforeBackoff);
        assert.strictEqual(reports.length, reportsBeforeBackoff);
      }),
  );

  it.effect(
    "refreshes projectTitle on iOS Live Activities, Android ongoing notifications, and relayed hub cards without re-alerting after a project rename",
    () =>
      Effect.gen(function* () {
        const iosPhone = "device-ios-rename" as PushDeviceId;
        const hubPhone = "device-hub-rename" as PushDeviceId;
        const {
          push,
          change,
          updateProjectMeta,
          register,
          taken,
          messages,
          reports,
          publishCount,
        } = yield* setup({ hubCovers: () => [hubPhone] });

        const waitingThread = THREAD;
        const activeThread = ThreadId.make("thread-active");
        const completedThread = ThreadId.make("thread-completed");
        yield* change({ id: waitingThread, pendingRuntimeRequest: approval });
        yield* change({ id: activeThread, status: "running", title: "Run tests" });
        yield* change({
          id: completedThread,
          status: "completed",
          title: "Finished build",
          latestRunCompletedAt: DateTime.makeUnsafe(0),
        });

        // Android ongoing notification
        yield* register(registration());
        // iOS Live Activity with an active update token
        yield* register(
          registration({
            platform: "ios",
            label: "iPhone",
            liveActivityStart: grant("start"),
          }),
          iosPhone,
        );
        yield* push.registerLiveActivity({
          caller: callerOf(SESSION),
          deviceId: iosPhone,
          grant: grant("update"),
        });
        yield* push.drain;
        // Device backed by a linked environment's hub card
        yield* register(
          registration({
            preferences: {
              notifyOnApproval: true,
              notifyOnInput: true,
              notifyOnCompletion: true,
              notifyOnFailure: true,
              activity: true,
              activityHub: EnvironmentId.make("env-hub"),
            },
          }),
          hubPhone,
        );
        // Move past the 1-second iOS Live Activity pacing window.
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;

        taken();
        messages.length = 0;
        const reportsBefore = reports.length;

        // Non-title project metadata updates (e.g. pin/folders) must not publish.
        const publishesBeforeMeta = publishCount();
        yield* updateProjectMeta({});
        assert.strictEqual(publishCount(), publishesBeforeMeta);
        assert.deepStrictEqual(taken(), []);

        // Renaming an unrelated project must not publish.
        yield* updateProjectMeta({ projectId: ProjectId.make("project-other"), title: "other" });
        assert.strictEqual(publishCount(), publishesBeforeMeta);
        assert.deepStrictEqual(taken(), []);

        // Renaming the tracked project updates all three surfaces without re-alerting.
        yield* updateProjectMeta({ title: "onicode-renamed" });
        const deliveries = taken();
        assert.deepStrictEqual(
          deliveries.map(({ alert }) => alert),
          [undefined, undefined],
        );
        const androidMsg = messages.find((m) => m.deviceId === PHONE);
        const iosMsg = messages.find((m) => m.deviceId === iosPhone);
        for (const msg of [androidMsg, iosMsg]) {
          assert.isDefined(msg?.activity?.state);
          assert.isUndefined(msg?.notification);
          const rows = msg?.activity?.state?.activities ?? [];
          assert.strictEqual(rows.length, 3);
          assert.deepStrictEqual(
            rows.map((row) => row.projectTitle),
            ["onicode-renamed", "onicode-renamed", "onicode-renamed"],
          );
        }
        // Pure project rename stays low-priority on iOS.
        assert.isUndefined(iosMsg?.activity?.urgent);
        // Relayed hub card receives the updated projectTitle for all tracked threads.
        assert.strictEqual(reports.length, reportsBefore + 1);
        assert.deepStrictEqual(
          reports.at(-1)?.request.threads.map((thread) => thread.projectTitle),
          ["onicode-renamed", "onicode-renamed", "onicode-renamed"],
        );
      }),
  );

  it.effect(
    "tracks projectId for threads added after registration and catches up missed renames after a project-stream retry",
    () =>
      Effect.gen(function* () {
        const { change, updateProjectMeta, failProjectStreamAndRename, register, taken, messages } =
          yield* setup();
        yield* register(registration());
        taken();
        messages.length = 0;

        // Add a thread after registration so threadProjects is populated via processThread (not seed).
        const lateThread = ThreadId.make("thread-late");
        yield* change({ id: lateThread, status: "running", title: "Late thread" });
        taken();
        messages.length = 0;

        yield* updateProjectMeta({ title: "renamed-live" });
        assert.deepStrictEqual(
          taken().map(({ alert }) => alert),
          [undefined],
        );
        assert.deepStrictEqual(
          messages.at(-1)?.activity?.state?.activities.map((row) => row.projectTitle),
          ["renamed-live", "renamed-live"],
        );

        // A rename committed during a project-stream outage is reconciled on retry without alerting.
        taken();
        messages.length = 0;
        yield* failProjectStreamAndRename("renamed-after-retry");
        assert.deepStrictEqual(
          taken().map(({ alert }) => alert),
          [undefined],
        );
        assert.deepStrictEqual(
          messages.at(-1)?.activity?.state?.activities.map((row) => row.projectTitle),
          ["renamed-after-retry", "renamed-after-retry"],
        );
      }),
  );

  it.effect(
    "drops settled threads with background holds immediately instead of counting them as working",
    () =>
      Effect.gen(function* () {
        const { push, change, register, taken, messages } = yield* setup();
        yield* register();
        taken();
        messages.length = 0;

        // Thread settles with a completed run still holding a background subagent / PR watch.
        yield* change(
          {
            status: "completed",
            settledOverride: "settled",
            pendingBackgroundTasks: [{ taskId: "sub-1", kind: "subagent" }],
            latestRunCompletedAt: DateTime.makeUnsafe(1_000),
            updatedAt: DateTime.makeUnsafe(1_000),
          },
          "thread.settled",
        );
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state, null);
      }),
  );

  it.effect(
    "hides a completed thread when snoozed later and ignores stale metadata/PR-sync resurfaces",
    () =>
      Effect.gen(function* () {
        const { push, change, register, restart, taken, messages } = yield* setup();
        yield* register();
        taken();

        // Thread completes at t = 0 and shows as Done.
        yield* change(finishedAt(0));
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.doneCount, 1);
        taken();
        messages.length = 0;

        // Snoozing the already-completed thread removes it immediately instead of extending it.
        yield* change(
          {
            ...finishedAt(0),
            snoozedAt: DateTime.makeUnsafe(10_000),
            snoozedUntil: DateTime.makeUnsafe(600_000),
            updatedAt: DateTime.makeUnsafe(10_000),
          },
          "thread.snoozed",
        );
        assert.strictEqual(messages.at(-1)?.activity?.state, null);
        taken();
        messages.length = 0;

        // Unsnoozing within 2 minutes shows the result again without alerting a second time.
        yield* change(
          {
            ...finishedAt(0),
            snoozedAt: null,
            snoozedUntil: null,
            updatedAt: DateTime.makeUnsafe(20_000),
          },
          "thread.unsnoozed",
        );
        assert.strictEqual(messages.at(-1)?.activity?.state?.doneCount, 1);
        assert.isUndefined(messages.at(-1)?.notification);
        taken();
        messages.length = 0;

        // After the 15m terminal window expires, metadata/PR-sync/unsettled/unsnooze events must
        // neither resurrect it live nor let a restart/reseed resurrect it.
        yield* TestClock.adjust("20 minutes");
        yield* push.drain;
        taken();
        messages.length = 0;
        const staleAt = 20 * 60_000 + 5_000;
        for (const eventType of [
          "thread.pull-request-synced",
          "thread.metadata-updated",
          "thread.pinned",
          "thread.unsettled",
          "thread.unsnoozed",
        ] as const) {
          yield* change(
            {
              ...finishedAt(0),
              snoozedAt: null,
              snoozedUntil: null,
              updatedAt: DateTime.makeUnsafe(staleAt),
            },
            eventType,
          );
          assert.deepStrictEqual(taken(), []);
        }

        // Restarting (re-running seed()) after updatedAt was bumped on the expired thread must also skip it.
        const restarted = yield* restart;
        yield* restarted.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state ?? null, null);
        taken();
        messages.length = 0;

        // A genuinely new run after a snooze round-trip still alerts normally.
        const freshAt = 21 * 60_000;
        yield* TestClock.adjust("1 minute");
        yield* change({
          ...finishedAt(freshAt),
          latestRunId: "run-new" as never,
          updatedAt: DateTime.makeUnsafe(freshAt),
        });
        yield* TestClock.adjust("5 seconds");
        yield* restarted.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.doneCount, 1);
        assert.strictEqual(messages.at(-1)?.notification?.body, "Agent finished · onicode");
      }),
  );

  it.effect(
    "deduplicates relayed hub threads across rotated peer sessions, evicts on empty relay, and keeps multi-peer titles deterministic",
    () =>
      Effect.gen(function* () {
        const { push, register, taken, messages } = yield* setup();
        const here = EnvironmentId.make("env-1");
        yield* register(
          registration({ preferences: { ...registration().preferences, activityHub: here } }),
        );
        taken();
        messages.length = 0;

        const relayedThread = (env: string, tid: string) => ({
          environmentId: EnvironmentId.make(env),
          threadId: ThreadId.make(tid),
          projectTitle: "proj",
          threadTitle: `Work ${tid}`,
          phase: "running" as const,
          headline: "Working",
          modelTitle: "Claude",
          updatedAt: EPOCH,
          deepLink: `/threads/${env}/${tid}`,
        });

        // Session 1 from peer env-peer reports two working threads (+ 1 local = 3 working).
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-peer-v1"),
          request: {
            label: "MacBook Pro",
            deviceIds: [PHONE],
            threads: [relayedThread("env-peer", "peer-1"), relayedThread("env-peer", "peer-2")],
          },
        });
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.activeCount, 3);
        assert.strictEqual(messages.at(-1)?.activity?.state?.title, "mac-mini · MacBook Pro");

        // Peer rotates to session 2 after peer-1 finishes; hub must evict session 1 completely
        // (2 working total, not 3 or 4, and no duplicate label) and ignore own-env echoes.
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-peer-v2"),
          request: {
            label: "MacBook Pro",
            deviceIds: [PHONE],
            threads: [relayedThread("env-peer", "peer-2"), relayedThread("env-1", THREAD)],
          },
        });
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.activeCount, 2);
        assert.strictEqual(messages.at(-1)?.activity?.state?.title, "mac-mini · MacBook Pro");
        assert.deepStrictEqual(
          messages.at(-1)?.activity?.state?.activities.map((row) => row.threadId),
          ["peer-2", THREAD],
        );

        // When session 2 later reports empty, session 1 must NOT come back as ghost working counts.
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-peer-v2"),
          request: {
            label: "MacBook Pro",
            deviceIds: [PHONE],
            threads: [],
          },
        });
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.activeCount, 1);
        assert.strictEqual(messages.at(-1)?.activity?.state?.title, "mac-mini");

        // Even if a rotated session's VERY FIRST report is already empty, carrying environmentId evicts prior sessions.
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-peer-v3"),
          request: {
            environmentId: EnvironmentId.make("env-peer"),
            label: "MacBook Pro",
            deviceIds: [PHONE],
            threads: [relayedThread("env-peer", "peer-3")],
          },
        });
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.activeCount, 2);
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-peer-v4"),
          request: {
            environmentId: EnvironmentId.make("env-peer"),
            label: "MacBook Pro",
            deviceIds: [PHONE],
            threads: [],
          },
        });
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.activeCount, 1);
        assert.strictEqual(messages.at(-1)?.activity?.state?.title, "mac-mini");

        // Multi-peer keepalives must keep the combined title deterministic so alternating refreshes do not flap.
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-alpha"),
          request: {
            environmentId: EnvironmentId.make("env-alpha"),
            label: "Alpha",
            deviceIds: [PHONE],
            threads: [relayedThread("env-alpha", "alpha-1")],
          },
        });
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-beta"),
          request: {
            environmentId: EnvironmentId.make("env-beta"),
            label: "Beta",
            deviceIds: [PHONE],
            threads: [relayedThread("env-beta", "beta-1")],
          },
        });
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.title, "mac-mini · Alpha · Beta");
        taken();
        messages.length = 0;

        // Alpha refreshes later (higher seq than Beta); title stays "mac-mini · Alpha · Beta" and sends no spurious push.
        yield* push.acceptRelay({
          sender: AuthSessionId.make("session-alpha"),
          request: {
            environmentId: EnvironmentId.make("env-alpha"),
            label: "Alpha",
            deviceIds: [PHONE],
            threads: [relayedThread("env-alpha", "alpha-1")],
          },
        });
        yield* push.drain;
        assert.deepStrictEqual(taken(), []);
      }),
  );

  it.effect(
    "tightens confirm grace when a completing run transitions to failed and cancels on restart",
    () =>
      Effect.gen(function* () {
        const { push, change, register, taken, messages } = yield* setup();
        yield* register();
        taken();
        messages.length = 0;

        // First hits 5s completion confirm grace, then 500ms later transitions to failed (2s grace).
        yield* change(finishedAt(0));
        yield* TestClock.adjust("500 millis");
        yield* change({
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe(500),
          updatedAt: DateTime.makeUnsafe(500),
        });
        // Should resolve after the shorter 2s failure grace (at t = 2500ms), before the original 5s deadline.
        yield* TestClock.adjust("2 seconds");
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.failedCount, 1);
      }),
  );

  it.effect(
    "recovers after a domain-event stream outage, retries transient reseed failures, flushes deferred alerts, and isolates reconcile read errors",
    () =>
      Effect.gen(function* () {
        let failSnapshotOnce = false;
        let failBrokenThreadRead = false;
        const BROKEN = ThreadId.make("thread-broken");
        const {
          push,
          change,
          mutateWithoutEvent,
          failDomainStreamAndMutate,
          register,
          taken,
          messages,
        } = yield* setup({
          onSnapshot: Effect.suspend(() => {
            if (!failSnapshotOnce) return Effect.void;
            failSnapshotOnce = false;
            return Effect.fail(
              new Orchestrator.OrchestratorProjectionError({
                threadId: THREAD,
                cause: new Error("transient sqlite busy"),
              }),
            );
          }),
          onThreadRead: (threadId) =>
            failBrokenThreadRead && threadId === BROKEN
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId,
                    cause: new Error("corrupt row"),
                  }),
                )
              : Effect.void,
        });
        yield* register();
        taken();
        messages.length = 0;

        // Simulate a domain-event stream drop where the first reseed also hits a transient DB error:
        // tracking must stay active and the scheduled reseed retry must recover and clear the card.
        failSnapshotOnce = true;
        yield* failDomainStreamAndMutate({
          ...finishedAt(1_000),
          settledOverride: "settled",
        });
        yield* TestClock.adjust("1 minute");
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state, null);

        // Start two running threads; fail reads for BROKEN during periodic reconcile while THREAD settles.
        // The error on BROKEN must not abort keepalive or stop THREAD from self-healing.
        yield* change({ id: THREAD, status: "running" });
        yield* change({ id: BROKEN, status: "running" });
        assert.strictEqual(messages.at(-1)?.activity?.state?.activeCount, 2);
        taken();
        messages.length = 0;

        failBrokenThreadRead = true;
        mutateWithoutEvent({
          id: THREAD,
          ...finishedAt(60_000),
          settledOverride: "settled",
        });
        yield* TestClock.adjust("50 minutes");
        yield* push.drain;
        // Confirmation grace of 5s runs after reconcile detects THREAD settled; BROKEN stays counted (1 active).
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.strictEqual(messages.at(-1)?.activity?.state?.activeCount, 1);

        // Keepalive must STILL be armed after the isolated reconcile error.
        taken();
        messages.length = 0;
        yield* TestClock.adjust("50 minutes");
        yield* push.drain;
        assert.strictEqual(taken().length, 1);
      }),
  );

  it.effect("flushes alerts deferred while a domain-event stream reseed is queued", () =>
    Effect.gen(function* () {
      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let blockNextRead = false;
      const { push, emit, triggerDomainStreamReseed, register, taken, messages } = yield* setup({
        onThreadRead: (threadId) =>
          Effect.gen(function* () {
            if (!blockNextRead || threadId !== THREAD) return;
            blockNextRead = false;
            yield* Deferred.succeed(readStarted, undefined);
            yield* Deferred.await(releaseRead);
          }),
      });
      yield* register();
      taken();
      messages.length = 0;

      // Pause inside processThread while an approval alert is being computed.
      blockNextRead = true;
      yield* emit({ pendingRuntimeRequest: approval });
      yield* Deferred.await(readStarted);

      // While processThread is paused, drop & reconnect the domain stream so queuedReseed is true
      // when case "thread" completes and defers pendingAlerts to case "reseed".
      yield* triggerDomainStreamReseed;
      yield* Deferred.succeed(releaseRead, undefined);
      yield* push.drain;
      assert.strictEqual(
        messages.some((message) => message.notification?.body === "Approval needed · onicode"),
        true,
      );
    }),
  );

  it.effect("tags readThread and processThread spans as routine spans", () => {
    const ended: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          ended.push(span);
        };
        return span;
      },
    });
    return Effect.gen(function* () {
      const { register, change } = yield* setup();
      yield* register();
      yield* change({ title: "Updated title" });

      const readSpans = ended.filter((span) => span.name === "PushNotifications.readThread");
      const processSpans = ended.filter((span) => span.name === "PushNotifications.processThread");
      assert.isAbove(readSpans.length, 0);
      assert.isAbove(processSpans.length, 0);
      assert.isTrue(
        [...readSpans, ...processSpans].every(
          (span) => span.attributes.get("onicode.trace.routine") === true,
        ),
      );
    }).pipe(Effect.withTracer(tracer));
  });

  it.effect(
    "suppresses failed push alerts while a crash-continuation outbox effect is pending, and notifies if recovery ends without restarting",
    () =>
      Effect.gen(function* () {
        const { push, sql, register, change, taken } = yield* setup();
        const runId = RunId.make("run:recovering-1");
        yield* register();
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: 1 },
        ]);

        const failedAt = yield* Clock.currentTimeMillis;
        const availableAt = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(failedAt), { seconds: 15 }),
        );
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(failedAt));
        yield* sql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            attempt_count, available_at, created_at, updated_at
          ) VALUES (
            ${`effect:crash-continuation:${runId}`},
            ${`command:crash-continuation:${runId}`},
            ${THREAD},
            'provider-runtime.continue',
            ${JSON.stringify({
              type: "provider-runtime.continue",
              sourceRunId: runId,
              cause: "provider_exit",
              recovery: { kind: "network", attempt: 1 },
            })},
            'pending',
            0,
            ${availableAt},
            ${nowIso},
            ${nowIso}
          )
        `;

        yield* change({
          status: "failed",
          latestRunId: runId,
          latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
        });
        // Even past the 2s failure confirmation window, no false-alarm alert fires during backoff.
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), []);

        // If recovery settles without starting a new run (e.g. blocked), the failure alert fires once settled.
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'succeeded'
          WHERE effect_id = ${`effect:crash-continuation:${runId}`}
        `;
        yield* TestClock.adjust("11 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: "Agent failed · onicode", active: 0 },
        ]);
      }),
  );

  it.effect(
    "never alerts failed when a pending crash continuation resumes and completes the thread",
    () =>
      Effect.gen(function* () {
        const { push, sql, register, change, taken } = yield* setup();
        const run1 = RunId.make("run:recovering-ok-1");
        const run2 = RunId.make("run:recovering-ok-2");
        yield* register();
        taken();

        const failedAt = yield* Clock.currentTimeMillis;
        const availableAt = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(failedAt), { seconds: 10 }),
        );
        const nowIso = DateTime.formatIso(DateTime.makeUnsafe(failedAt));
        yield* sql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            attempt_count, available_at, created_at, updated_at
          ) VALUES (
            ${`effect:crash-continuation:${run1}`},
            ${`command:crash-continuation:${run1}`},
            ${THREAD},
            'provider-runtime.continue',
            ${JSON.stringify({
              type: "provider-runtime.continue",
              sourceRunId: run1,
              cause: "provider_exit",
              recovery: { kind: "crash", attempt: 2 },
            })},
            'pending',
            0,
            ${availableAt},
            ${nowIso},
            ${nowIso}
          )
        `;

        yield* change({
          status: "failed",
          latestRunId: run1,
          latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
        });
        yield* TestClock.adjust("5 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), []);

        // Recovery starts run 2 and completes it.
        yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET status = 'succeeded'
          WHERE effect_id = ${`effect:crash-continuation:${run1}`}
        `;
        yield* change({ status: "running", latestRunId: run2, latestRunCompletedAt: null });
        const completedAt = yield* Clock.currentTimeMillis;
        yield* change({
          status: "completed",
          latestRunId: run2,
          latestRunCompletedAt: DateTime.makeUnsafe(completedAt),
        });
        yield* TestClock.adjust("6 seconds");
        yield* push.drain;
        const deliveries = taken();
        assert.isFalse(deliveries.some((d) => d.alert?.includes("Agent failed")));
        assert.isTrue(deliveries.some((d) => d.alert === "Agent finished · onicode"));
      }),
  );

  it.effect(
    "holds an Auto pool thread in running during the 6s failover window so Live Activity never flashes red, then emits a calm account-free reset headline when unrecovered",
    () =>
      Effect.gen(function* () {
        const { push, register, change, taken } = yield* setup();
        const run1 = RunId.make("run:pool-limit-1");
        yield* register();
        assert.deepStrictEqual(taken(), [
          { grant: "grant_notification", alert: undefined, active: 1 },
        ]);

        const failedAt = yield* Clock.currentTimeMillis;
        const resetAtIso = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(failedAt), { minutes: 42 }),
        );
        yield* change({
          status: "failed",
          latestRunId: run1,
          latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
          accountRouting: { mode: "auto", poolId: "antigravity-accounts" as never },
          lastErrorClass: "usage_limit",
          usageLimitResetAt: resetAtIso,
        });

        // Within the 6s pool failover hold, Live Activity stays smoothly running with zero red flash or failure alert.
        yield* TestClock.adjust("4 seconds");
        yield* push.drain;
        assert.deepStrictEqual(taken(), []);

        // Past the hold with no failover or auto-resume, alert shows calm static account-free headline
        // (never a stale countdown on Live Activity) and separate detail.
        yield* TestClock.adjust("4 seconds");
        yield* push.drain;
        const deliveries = taken();
        assert.strictEqual(deliveries.length, 1);
        assert.strictEqual(deliveries[0]?.alert, "Usage limit reached · onicode");
        assert.isFalse(deliveries[0]?.alert?.includes("antigravity") === true);
      }),
  );

  it.effect(
    "delivers failure push when per-run limitRecovery explicitly disables autoResume even if global autoResumeLimitedThreads is true",
    () =>
      Effect.gen(function* () {
        const { push, register, change, taken } = yield* setup({
          settings: { autoResumeLimitedThreads: true },
        });
        const run1 = RunId.make("run:pool-optout-1");
        yield* register();
        taken();

        const failedAt = yield* Clock.currentTimeMillis;
        const resetAtIso = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(failedAt), { minutes: 30 }),
        );
        yield* change({
          status: "failed",
          latestRunId: run1,
          latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
          accountRouting: { mode: "auto", poolId: "antigravity-accounts" as never },
          lastErrorClass: "usage_limit",
          usageLimitResetAt: resetAtIso,
          limitRecovery: {
            runId: run1,
            resetAt: resetAtIso,
            autoResume: false,
            snooze: false,
          },
        });

        yield* TestClock.adjust("10 seconds");
        yield* push.drain;
        const deliveries = taken();
        assert.strictEqual(deliveries.length, 1);
        assert.strictEqual(deliveries[0]?.alert, "Usage limit reached · onicode");
      }),
  );

  it.effect(
    "suppresses noisy failure push when all pool accounts are exhausted and auto-resume is armed",
    () =>
      Effect.gen(function* () {
        const { push, register, change, taken } = yield* setup();
        const run1 = RunId.make("run:pool-autoresume-1");
        yield* register();
        taken();

        const failedAt = yield* Clock.currentTimeMillis;
        const resetAtIso = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(failedAt), { minutes: 30 }),
        );
        yield* change({
          status: "failed",
          latestRunId: run1,
          latestRunCompletedAt: DateTime.makeUnsafe(failedAt),
          accountRouting: { mode: "auto", poolId: "antigravity-accounts" as never },
          lastErrorClass: "usage_limit",
          usageLimitResetAt: resetAtIso,
          limitRecovery: {
            runId: run1,
            resetAt: resetAtIso,
            autoResume: true,
            snooze: false,
          },
        });

        yield* TestClock.adjust("10 seconds");
        yield* push.drain;
        const deliveries = taken();
        assert.isFalse(deliveries.some((d) => d.alert !== undefined));
      }),
  );
});

describe("pushGatewayOrigin", () => {
  it.each([
    ["https://push.example.com/", "https://push.example.com"],
    ["https://push.example.com/v1?x=1", "https://push.example.com"],
    ["http://localhost:8787", "http://localhost:8787"],
    ["http://push.example.com", null],
    ["javascript:alert(1)", null],
    ["push.example.com", null],
  ])("%s is delivered to %s", (value, origin) => {
    assert.strictEqual(PushNotifications.pushGatewayOrigin(value), origin);
  });
});
