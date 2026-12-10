import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { type ClientDiagnosticEvent, ClientDiagnostics } from "../platform/diagnostics.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { type EnvironmentShellState, makeEnvironmentShellState } from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: { _tag: "Bearer", token: "test-token" },
  target: TARGET,
};

const LIVE_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

function session(
  client: WsRpcProtocolClient,
  config: Record<string, unknown> = {
    shellResumeCompletionMarker: true,
    environment: { serverVersion: "1.0.0" },
  },
): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed(config as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    requestUnanswered: () => Effect.never,
    closed: Effect.never,
  };
}

const makePersistenceHarness = Effect.fn("test.makeShellPersistenceHarness")(function* (
  saveShell: Persistence.EnvironmentCacheStore["Service"]["saveShell"],
  cachedShell?: Persistence.CachedShellSnapshot,
) {
  const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
  } as unknown as WsRpcProtocolClient;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    closed: Effect.never,
  });
  const cache = Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeed(Option.fromUndefinedOr(cachedShell)),
    saveShell,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });
  const state = yield* makeEnvironmentShellState().pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, cache),
    Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
      load: () => Effect.succeedNone,
    }),
  );
  const send = Effect.fn("test.sendShellItem")(function* (
    item: OrchestrationV2ShellStreamItem,
    ready: (snapshot: OrchestrationV2ShellSnapshot) => boolean,
  ) {
    const previous = yield* SubscriptionRef.get(state);
    yield* Queue.offer(events, item);
    return yield* SubscriptionRef.changes(state).pipe(
      Stream.filter((value) => value !== previous),
      Stream.map((value) => value.snapshot),
      Stream.filter(Option.isSome),
      Stream.map((value) => value.value),
      Stream.filter(ready),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  });
  yield* send(
    cachedShell === undefined
      ? { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT }
      : { kind: "synchronized" },
    () => true,
  );
  return { state, send };
});

describe("environment shell synchronization", () => {
  it.effect.each([
    { bufferSize: Infinity, expectedSequences: [51], existingRows: false },
    { bufferSize: Infinity, expectedSequences: [51], existingRows: true },
    // RpcClient defaults to a 16-event buffer, which splits larger server chunks.
    { bufferSize: 16, expectedSequences: [17, 33, 49, 51], existingRows: false },
    { bufferSize: 16, expectedSequences: [17, 33, 49, 51], existingRows: true },
  ])("batches $bufferSize events (existing: $existingRows)", (input) =>
    Effect.gen(function* () {
      const { bufferSize, expectedSequences, existingRows } = input;
      const events = yield* Queue.bounded<OrchestrationV2ShellStreamItem>(bufferSize);
      let rowVisits = 0;
      const rows = Array.from({ length: 50 }, (_, index) => ({
        ...v2ThreadShell,
        get id() {
          rowVisits += 1;
          return ThreadId.make(`thread-${index}`);
        },
      }));
      const batchSnapshot = { ...LIVE_SHELL_SNAPSHOT, threads: existingRows ? rows : [] };
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const activeSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
        Option.some(session(client)),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
        closed: Effect.never,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(
          ShellSnapshotLoader.ShellSnapshotLoader,
          ShellSnapshotLoader.ShellSnapshotLoader.of({
            load: () => Effect.succeedNone,
          }),
        ),
      );
      yield* SubscriptionRef.set(supervisorState, {
        desired: true,
        network: "online",
        phase: "connected",
        stage: null,
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: [],
      });
      yield* Queue.offer(events, { kind: "snapshot", snapshot: batchSnapshot });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      // Observe before publishing so no batch can arrive before the subscription.
      const observed = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.drop(1),
        Stream.takeUntil(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 51,
        ),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );
      rowVisits = 0;
      yield* Queue.offerAll(
        events,
        Array.from({ length: 50 }, (_, index) => ({
          kind: "thread.updated" as const,
          sequence: 2 + index,
          location: "active" as const,
          thread: {
            ...v2ThreadShell,
            get id() {
              rowVisits += 1;
              return ThreadId.make(`thread-${index}`);
            },
            title: "Updated",
          },
        })),
      );
      const states = yield* Fiber.join(observed);
      if (existingRows) {
        // Index each received batch once; distinct updates must not rescan every row.
        expect(rowVisits).toBeLessThanOrEqual(50 * (expectedSequences.length + 10));
      }
      const snapshots = states.map((state) => Option.getOrThrow(state.snapshot));
      expect(snapshots.map((snapshot) => snapshot.snapshotSequence)).toEqual(expectedSequences);
      expect(snapshots.at(-1)!.threads.map((thread) => thread.id)).toEqual(
        Array.from({ length: 50 }, (_, index) => `thread-${index}`),
      );

      const removedObserved = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 52,
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offerAll(events, [
        { kind: "future.event", sequence: 99 } as never,
        {
          kind: "thread.removed",
          sequence: 52,
          location: "active",
          threadId: ThreadId.make("thread-0"),
        },
        {
          kind: "thread.removed",
          sequence: 51,
          location: "active",
          threadId: ThreadId.make("thread-1"),
        },
      ]);
      const removedState = Option.getOrThrow(yield* Fiber.join(removedObserved));
      expect(removedState.generation).toBe(states.at(-1)!.generation);
      expect([...removedState.removedAt]).toEqual([[ThreadId.make("thread-0"), 52]]);

      // An authoritative snapshot resets even a higher live cursor in the same batch.
      const resetRow = { ...v2ThreadShell, id: ThreadId.make("reset-row") };
      const resetObserved = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (state) => Option.isSome(state.snapshot) && state.snapshot.value.snapshotSequence === 4,
        ),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Queue.offerAll(events, [
        {
          kind: "thread.removed",
          sequence: 52,
          location: "active",
          threadId: ThreadId.make("thread-0"),
        },
        {
          kind: "snapshot",
          snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 2, threads: [resetRow] },
        },
        { kind: "thread.removed", sequence: 2, location: "active", threadId: resetRow.id },
        {
          kind: "thread.updated",
          sequence: 3,
          location: "active",
          thread: { ...resetRow, title: "After reset" },
        },
        { kind: "synchronized" },
        {
          kind: "thread.updated",
          sequence: 4,
          location: "active",
          thread: { ...resetRow, title: "After completion" },
        },
      ]);
      const resetState = Option.getOrThrow(yield* Fiber.join(resetObserved));
      expect(resetState.status).toBe("live");
      expect(resetState.generation).toBeGreaterThan(removedState.generation);
      expect(resetState.removedAt.size).toBe(0);
      expect(Option.getOrThrow(resetState.snapshot).threads).toEqual([
        { ...resetRow, title: "After completion" },
      ]);
    }),
  );

  it.effect("skips unchanged shell writes, persists resets and flushes changed rows", () =>
    Effect.gen(function* () {
      const saved = yield* SubscriptionRef.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const h = yield* makePersistenceHarness((_id, snapshot) =>
            SubscriptionRef.update(saved, (values) => [...values, snapshot]),
          );
          yield* TestClock.adjust("500 millis");
          yield* h.send(
            { kind: "thread.updated", sequence: 10, location: "active", thread: v2ThreadShell },
            (snapshot) => snapshot.snapshotSequence === 10,
          );
          yield* TestClock.adjust("10 seconds");
          expect(
            (yield* SubscriptionRef.get(saved)).map((snapshot) => snapshot.snapshotSequence),
          ).toEqual([1]);
          const live = Option.getOrThrow((yield* SubscriptionRef.get(h.state)).snapshot);
          expect(live.snapshotSequence).toBe(10);
          const enriched = yield* h.send(
            {
              kind: "snapshot",
              snapshot: { ...live, projects: live.projects.map((project) => ({ ...project })) },
              resolvedRepositoryIdentityRoots: live.projects.map(
                (project) => project.workspaceRoot,
              ),
            },
            () => true,
          );
          expect(enriched.projects).toEqual(live.projects);
          expect(enriched.snapshotSequence).toBe(10);
          yield* TestClock.adjust("10 seconds");
          expect(
            (yield* SubscriptionRef.get(saved)).map((snapshot) => snapshot.snapshotSequence),
          ).toEqual([1]);
          yield* h.send(
            { kind: "snapshot", snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 4 } },
            (snapshot) => snapshot.snapshotSequence === 4,
          );
          yield* TestClock.adjust("10 seconds");
          yield* h.send(
            {
              kind: "snapshot",
              snapshot: {
                ...LIVE_SHELL_SNAPSHOT,
                snapshotSequence: 4,
                projects: [{ ...v2Project, title: "Changed at same sequence" }],
              },
            },
            (snapshot) => snapshot.projects[0]?.title === "Changed at same sequence",
          );
        }),
      );
      expect(
        (yield* SubscriptionRef.get(saved)).map((snapshot) => [
          snapshot.snapshotSequence,
          snapshot.projects[0]?.title,
        ]),
      ).toEqual([
        [1, v2Project.title],
        [4, v2Project.title],
        [4, "Changed at same sequence"],
      ]);
    }),
  );

  it.effect("reuses unchanged thread rows in an authoritative reconnect snapshot", () =>
    Effect.gen(function* () {
      const h = yield* makePersistenceHarness(() => Effect.void);
      const renamed = { ...v2ThreadShell, id: ThreadId.make("renamed-thread") };
      const linked = {
        ...v2ThreadShell,
        id: ThreadId.make("linked-thread"),
        pullRequests: [{ linked: true }] as never,
      };
      const previous = yield* h.send(
        {
          kind: "snapshot",
          snapshot: {
            ...LIVE_SHELL_SNAPSHOT,
            snapshotSequence: 2,
            threads: [v2ThreadShell, renamed, linked],
          },
        },
        (snapshot) => snapshot.snapshotSequence === 2,
      );

      const replacement = yield* h.send(
        {
          kind: "snapshot",
          snapshot: {
            ...previous,
            snapshotSequence: 3,
            threads: [
              { ...v2ThreadShell, modelSelection: { ...v2ThreadShell.modelSelection } },
              { ...renamed, title: "Renamed on reconnect" },
              { ...linked, pullRequests: undefined },
            ],
          },
        },
        (snapshot) => snapshot.snapshotSequence === 3,
      );

      expect(replacement.threads[0]).toBe(previous.threads[0]);
      expect(replacement.threads[1]).not.toBe(previous.threads[1]);
      expect(replacement.threads[1]?.title).toBe("Renamed on reconnect");
      // Socket rows carry their links, so an omitted field is not filled from the old row.
      expect(replacement.threads[2]?.pullRequests).toBeUndefined();
    }),
  );

  it.effect("publishes only the connection stages that change the shell", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
      } as unknown as WsRpcProtocolClient;
      const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: supervisorState,
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
        closed: Effect.never,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(
          Persistence.EnvironmentCacheStore,
          Persistence.EnvironmentCacheStore.of({
            loadShell: () => Effect.succeedNone,
            saveShell: () => Effect.void,
            loadThread: () => Effect.succeedNone,
            saveThread: () => Effect.void,
            removeThread: () => Effect.void,
            loadServerConfig: () => Effect.succeedNone,
            saveServerConfig: () => Effect.void,
            loadVcsRefs: () => Effect.succeedNone,
            saveVcsRefs: () => Effect.void,
            removeVcsRefs: () => Effect.void,
            clearVcsRefs: () => Effect.void,
            clear: () => Effect.void,
          }),
        ),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
          load: () => Effect.succeedNone,
        }),
      );
      const report = (phase: Pick<SupervisorConnectionState, "phase" | "stage">) =>
        SubscriptionRef.set(supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online" as const,
          ...phase,
        });

      yield* report({ phase: "connecting", stage: "synchronizing" });
      yield* Queue.offer(events, { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT });
      yield* Queue.offer(events, { kind: "synchronized" });
      yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.status === "live"),
        Stream.runHead,
      );

      let disconnects = 0;
      const statuses = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.map((state) => state.status),
        Stream.takeUntil((status) => status === "cached" && ++disconnects === 2),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* report({ phase: "connected", stage: null });
      yield* report({ phase: "backoff", stage: null });
      yield* report({ phase: "connecting", stage: "preparing" });
      yield* report({ phase: "connecting", stage: "opening" });
      yield* report({ phase: "connecting", stage: "synchronizing" });
      yield* report({ phase: "backoff", stage: null });

      expect(yield* Fiber.join(statuses)).toEqual(["live", "cached", "synchronizing", "cached"]);
    }),
  );

  it.effect("opts in to shell omissions and counts authoritative snapshots and removals", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const subscribeInputs = yield* Queue.unbounded<unknown>();
      const loadOptions = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
          Stream.unwrap(
            Queue.offer(subscribeInputs, input).pipe(Effect.as(Stream.fromQueue(events))),
          ),
      } as unknown as WsRpcProtocolClient;
      const familySession: RpcSession.RpcSession = {
        ...session(client),
        initialConfig: Effect.succeed({
          shellResumeCompletionMarker: true,
          shellThreadFamilies: true,
          shellOlderSettled: true,
          environment: { serverVersion: "1.0.0", databaseMigration: 70 },
        } as never),
      };
      const activeSession = yield* SubscriptionRef.make(Option.some(familySession));
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: activeSession,
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
        closed: Effect.never,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: (_prepared, options) =>
          Ref.update(loadOptions, (all) => [...all, options]).pipe(
            Effect.as(Option.some(LIVE_SHELL_SNAPSHOT)),
          ),
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );
      const stateWhere = (predicate: (state: EnvironmentShellState) => boolean) =>
        SubscriptionRef.changes(shellState).pipe(Stream.filter(predicate), Stream.runHead);

      // Both transports must omit, or omitted children would come back through the socket.
      expect(yield* Queue.take(subscribeInputs)).toMatchObject({
        afterSequence: 1,
        omitIdleSubagents: true,
        omitOlderSettled: true,
      });
      expect(yield* Ref.get(loadOptions)).toEqual([
        { omitIdleSubagents: true, omitOlderSettled: true },
      ]);
      const loaded = Option.getOrThrow(yield* stateWhere((state) => state.generation > 0));
      expect(loaded.removedAt.size).toBe(0);

      const gone = ThreadId.make("thread-gone");
      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: { ...LIVE_SHELL_SNAPSHOT, threads: [] },
        resolvedRepositoryIdentityRoots: [],
      });
      yield* Queue.offer(events, {
        kind: "thread.removed",
        sequence: 2,
        location: "active",
        threadId: gone,
      });
      const removed = Option.getOrThrow(yield* stateWhere((state) => state.removedAt.size > 0));
      // An enrichment refresh is not authoritative.
      expect(removed.generation).toBe(loaded.generation);
      expect(removed.removedAt.get(gone)).toBe(2);

      yield* Queue.offer(events, {
        kind: "snapshot",
        snapshot: { ...LIVE_SHELL_SNAPSHOT, snapshotSequence: 5 },
      });
      const reset = Option.getOrThrow(
        yield* stateWhere((state) => state.generation > loaded.generation),
      );
      expect(reset.removedAt.size).toBe(0);

      // A reconnect resumes the server-loaded shell from its cursor, with no second HTTP load.
      yield* SubscriptionRef.set(activeSession, Option.some({ ...familySession }));
      expect(yield* Queue.take(subscribeInputs)).toMatchObject({
        afterSequence: 5,
        omitIdleSubagents: true,
        omitOlderSettled: true,
      });
      expect(yield* Ref.get(loadOptions)).toHaveLength(1);

      // A migrated server may have rewritten rows without events, so it reloads.
      yield* SubscriptionRef.set(
        activeSession,
        Option.some({
          ...familySession,
          initialConfig: familySession.initialConfig.pipe(
            Effect.map((config) => ({
              ...config,
              environment: { ...config.environment, databaseMigration: 71 },
            })),
          ),
        }),
      );
      yield* Queue.take(subscribeInputs);
      expect(yield* Ref.get(loadOptions)).toHaveLength(2);
    }),
  );
});

describe("environment shell cold start", () => {
  const NOW = 1_800_000_000_000;
  const HOUR = 60 * 60 * 1000;
  const CACHED_SEQUENCE = 7;
  const HTTP_SEQUENCE = 9;
  // What `session()` advertises: server 1.0.0, no omissions, no migration.
  const CURRENT_ORIGIN = {
    serverVersion: "1.0.0",
    databaseMigration: null,
    omitIdleSubagents: false,
    omitOlderSettled: false,
  };
  const RECENT_ORIGIN = { ...CURRENT_ORIGIN, snapshotAt: NOW - HOUR };

  // A server that names its shell flags in the descriptor, and the matching live config.
  const FAMILY_DESCRIPTOR = {
    serverVersion: "1.0.0",
    capabilities: { shellThreadFamilies: true, shellOlderSettled: true },
  } as ExecutionEnvironmentDescriptor;
  const FAMILY_CONFIG = {
    shellThreadFamilies: true,
    shellOlderSettled: true,
    environment: { serverVersion: "1.0.0" },
  };
  const FAMILY_FLAGS = { omitIdleSubagents: true, omitOlderSettled: true };
  const SHELL_WIRE_FLAGS = {
    compactShell: true,
    compactIds: true,
    acceptShellDeltas: true,
  };

  const makeColdStart = Effect.fn("test.makeColdStartShell")(function* (
    origin: Persistence.ShellCacheOrigin | undefined,
    cachedSequenceOrOptions:
      | number
      | {
          readonly cachedSequence?: number;
          readonly snapshotSequence?: number;
          readonly holdLoads?: boolean;
          readonly config?: Record<string, unknown>;
          readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
          // Answers HTTP loads with these rows' links deferred to this effect.
          readonly loadPullRequests?: Effect.Effect<ReadonlyMap<ThreadId, ReadonlyArray<never>>>;
        } = CACHED_SEQUENCE,
  ) {
    const options =
      typeof cachedSequenceOrOptions === "number"
        ? { cachedSequence: cachedSequenceOrOptions }
        : cachedSequenceOrOptions;
    const cachedSequence = options.cachedSequence ?? CACHED_SEQUENCE;
    const baseSnapshotSequence = options.snapshotSequence ?? HTTP_SEQUENCE;
    yield* TestClock.setTime(NOW);
    const subscriptions = yield* Queue.unbounded<{
      readonly input: unknown;
      readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
    }>();
    const saved = yield* Queue.unbounded<{
      readonly snapshot: OrchestrationV2ShellSnapshot;
      readonly origin: Persistence.ShellCacheOrigin | undefined;
    }>();
    const loadOptions = yield* Queue.unbounded<{
      readonly omitIdleSubagents: boolean;
      readonly omitOlderSettled: boolean;
    }>();
    const loadGate = yield* Deferred.make<void>();
    const httpLoads = yield* Ref.make(0);
    const client = {
      [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
            yield* Queue.offer(subscriptions, { input, events });
            return Stream.fromQueue(events);
          }),
        ),
    } as unknown as WsRpcProtocolClient;
    const activeSession = yield* SubscriptionRef.make(Option.some(session(client, options.config)));
    const prepared = yield* SubscriptionRef.make(Option.some(PREPARED));
    const connectionState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: TARGET,
      state: connectionState,
      session: activeSession,
      prepared,
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
      closed: Effect.never,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const cache = Persistence.EnvironmentCacheStore.of({
      loadShell: () =>
        Effect.succeedSome({
          ...v2ShellSnapshot,
          ...(options.threads === undefined ? {} : { threads: options.threads }),
          snapshotSequence: cachedSequence,
          ...(origin === undefined ? {} : { origin }),
        }),
      saveShell: (_environmentId, snapshot, origin?: Persistence.ShellCacheOrigin) =>
        Queue.offer(saved, { snapshot, origin }).pipe(Effect.asVoid),
      loadThread: () => Effect.succeedNone,
      saveThread: () => Effect.void,
      removeThread: () => Effect.void,
      loadServerConfig: () => Effect.succeedNone,
      saveServerConfig: () => Effect.void,
      loadVcsRefs: () => Effect.succeedNone,
      saveVcsRefs: () => Effect.void,
      removeVcsRefs: () => Effect.void,
      clearVcsRefs: () => Effect.void,
      clear: () => Effect.void,
    });
    const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
      load: (_prepared, loadInput) =>
        Effect.gen(function* () {
          yield* Queue.offer(loadOptions, {
            omitIdleSubagents: loadInput?.omitIdleSubagents === true,
            omitOlderSettled: loadInput?.omitOlderSettled === true,
          });
          if (options.holdLoads) {
            yield* Deferred.await(loadGate);
          }
          const count = yield* Ref.updateAndGet(httpLoads, (n) => n + 1);
          return Option.some<ShellSnapshotLoader.ShellHttpAnswer>({
            ...v2ShellSnapshot,
            ...(options.threads === undefined
              ? {}
              : { threads: options.threads.map(({ pullRequests: _links, ...row }) => row) }),
            ...(options.loadPullRequests === undefined
              ? {}
              : { loadPullRequests: options.loadPullRequests }),
            snapshotSequence: baseSnapshotSequence + count - 1,
            projectIdentities: `identities-${count}`,
          });
        }),
    });
    const reports = yield* Queue.unbounded<ClientDiagnosticEvent>();
    const shellState = yield* makeEnvironmentShellState().pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.provideService(Persistence.EnvironmentCacheStore, cache),
      Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      Effect.provideService(ClientDiagnostics, {
        report: (event) => Queue.offerUnsafe(reports, event),
      }),
    );
    return {
      shellState,
      subscriptions,
      reports,
      loadOptions,
      releaseLoads: Deferred.succeed(loadGate, undefined).pipe(Effect.asVoid),
      markConnected: SubscriptionRef.set(connectionState, {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online" as const,
        phase: "connected" as const,
      }),
      saved,
      httpLoads,
      reconnect: SubscriptionRef.set(activeSession, Option.some(session(client, options.config))),
      liveAt: (sequence: number) =>
        SubscriptionRef.changes(shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === sequence),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        ),
    };
  });

  it.effect.each([
    { label: "a recent matching origin", origin: RECENT_ORIGIN, resumes: true },
    { label: "no origin", origin: undefined, resumes: false },
    {
      label: "other omissions",
      origin: { ...RECENT_ORIGIN, omitIdleSubagents: true },
      resumes: false,
    },
    {
      label: "another migration",
      origin: { ...RECENT_ORIGIN, databaseMigration: 70 },
      resumes: false,
    },
    {
      label: "another server version",
      origin: { ...RECENT_ORIGIN, serverVersion: "0.9.0" },
      resumes: false,
    },
    {
      label: "a 12 hour old origin",
      origin: { ...RECENT_ORIGIN, snapshotAt: NOW - 12 * HOUR },
      resumes: false,
    },
  ])("starts from a cache with $label (resumes: $resumes)", ({ origin, resumes }) =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(origin);
      const first = yield* Queue.take(h.subscriptions);
      const sequence = resumes ? CACHED_SEQUENCE : HTTP_SEQUENCE;
      expect(first.input).toMatchObject({ afterSequence: sequence });
      // Only held rows may be refused; a fresh snapshot's cursor never loops back to HTTP.
      if (resumes) expect(first.input).toMatchObject({ httpSnapshotFallback: true });
      else expect(first.input).not.toHaveProperty("httpSnapshotFallback");
      expect(yield* Ref.get(h.httpLoads)).toBe(resumes ? 0 : 1);

      // Thread families, older threads, and search wait for a nonzero generation.
      yield* Queue.offer(first.events, { kind: "synchronized" });
      expect((yield* h.liveAt(sequence)).generation).toBeGreaterThan(0);

      if (!resumes) {
        // The next cold start may resume from this snapshot.
        yield* TestClock.adjust("500 millis");
        expect(yield* Queue.take(h.saved)).toMatchObject({
          snapshot: { snapshotSequence: HTTP_SEQUENCE },
          origin: { ...CURRENT_ORIGIN, snapshotAt: NOW },
        });
      }
    }),
  );

  it.effect("keeps a late HTTP link fill off rows a socket snapshot confirmed", () =>
    Effect.gen(function* () {
      const row = { ...v2ThreadShell, pullRequests: [] };
      const linksReady = yield* Deferred.make<void>();
      const h = yield* makeColdStart(undefined, {
        threads: [row],
        loadPullRequests: Deferred.await(linksReady).pipe(
          Effect.as(new Map([[row.id, [{ stale: true }] as never]])),
        ),
      });
      yield* Queue.take(h.loadOptions);
      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offerAll(first.events, [
        {
          kind: "snapshot",
          // A decoded copy, as the socket delivers it.
          snapshot: {
            ...v2ShellSnapshot,
            snapshotSequence: HTTP_SEQUENCE + 1,
            threads: [{ ...row }],
          },
        },
        { kind: "synchronized" },
      ]);
      yield* h.liveAt(HTTP_SEQUENCE + 1);

      // The fill still targets the HTTP rows; an equal socket row must not be one of them.
      // Rows waiting for the fill are never saved, so the first save comes either from a
      // socket snapshot free of fill targets or after the fill has written its links.
      yield* Deferred.succeed(linksReady, undefined);
      yield* TestClock.adjust("500 millis");
      const { snapshot } = yield* Queue.take(h.saved);
      expect(snapshot.snapshotSequence).toBe(HTTP_SEQUENCE + 1);
      expect(snapshot.threads[0]?.pullRequests).toEqual([]);
    }),
  );

  it.effect("resubscribes a connected shell whose completion marker never arrives", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(RECENT_ORIGIN);
      const lost = yield* Queue.take(h.subscriptions);
      expect(lost.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });

      // Still connecting: the supervisor owns that wait.
      yield* TestClock.adjust("30 seconds");
      expect(yield* Queue.size(h.subscriptions)).toBe(0);

      yield* h.markConnected;
      yield* TestClock.adjust("30 seconds");
      const retried = yield* Queue.poll(h.subscriptions);
      expect(Option.isSome(retried)).toBe(true);
      expect(yield* Queue.take(h.reports)).toMatchObject({
        name: "environment_shell_stalled",
        attributes: { stalls: 1, awaiting_completion: true, has_snapshot: true },
      });

      yield* Queue.offer(Option.getOrThrow(retried).events, { kind: "synchronized" });
      yield* h.liveAt(CACHED_SEQUENCE);
      yield* TestClock.adjust("10 minutes");
      expect(yield* Queue.size(h.subscriptions)).toBe(0);
    }),
  );

  it.effect("keeps syncing row status after a shell stream defect", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(RECENT_ORIGIN);
      const rowUpdate = (sequence: number, status: "completed" | "running") => ({
        kind: "thread.updated" as const,
        sequence,
        location: "active" as const,
        thread: { ...v2ThreadShell, status },
      });
      const liveRow = (sequence: number, status: "completed" | "running") =>
        SubscriptionRef.changes(h.shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(
                state.snapshot,
                (snapshot) =>
                  snapshot.snapshotSequence === sequence &&
                  snapshot.threads.some(
                    (thread) => thread.id === v2ThreadShell.id && thread.status === status,
                  ),
              ),
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );

      const first = yield* Queue.take(h.subscriptions);
      yield* Queue.offerAll(first.events, [
        rowUpdate(CACHED_SEQUENCE + 1, "completed"),
        { kind: "synchronized" },
      ]);
      yield* liveRow(CACHED_SEQUENCE + 1, "completed");

      const failWithDefect = (events: typeof first.events) =>
        Queue.failCause(events, Cause.die(new Error("shell invariant failed"))).pipe(
          Effect.andThen(
            SubscriptionRef.changes(h.shellState).pipe(
              Stream.filter((state) =>
                Option.exists(
                  state.error,
                  (error) => error === "Could not synchronize environment data.",
                ),
              ),
              Stream.runHead,
            ),
          ),
        );

      yield* failWithDefect(first.events);
      yield* h.reconnect;
      const resumed = yield* Queue.take(h.subscriptions);
      expect(resumed.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 1 });
      yield* Queue.offerAll(resumed.events, [
        rowUpdate(CACHED_SEQUENCE + 2, "running"),
        { kind: "synchronized" },
      ]);
      expect((yield* liveRow(CACHED_SEQUENCE + 2, "running")).error).toEqual(Option.none());

      // Without a reconnect or wakeup, the stream resubscribes once the backoff passes.
      yield* failWithDefect(resumed.events);
      yield* TestClock.adjust("250 millis");
      const retried = yield* Queue.take(h.subscriptions);
      expect(retried.input).toMatchObject({ afterSequence: CACHED_SEQUENCE + 2 });
    }),
  );

  it.effect("reloads over HTTP when the server answers a resume with snapshot-required", () =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(RECENT_ORIGIN);

      const coldResume = yield* Queue.take(h.subscriptions);
      expect(coldResume.input).toMatchObject({ afterSequence: CACHED_SEQUENCE });
      yield* Queue.offer(coldResume.events, { kind: "snapshot-required" });
      const coldReload = yield* Queue.take(h.subscriptions);
      expect(coldReload.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
      expect(coldReload.input).not.toHaveProperty("httpSnapshotFallback");
      expect(yield* Ref.get(h.httpLoads)).toBe(1);
      yield* Queue.offer(coldReload.events, { kind: "synchronized" });
      expect((yield* h.liveAt(HTTP_SEQUENCE)).generation).toBeGreaterThan(0);

      // A warm reconnect resumes the in-memory shell and falls back the same way.
      yield* h.reconnect;
      const warmResume = yield* Queue.take(h.subscriptions);
      expect(warmResume.input).toMatchObject({
        afterSequence: HTTP_SEQUENCE,
        httpSnapshotFallback: true,
      });
      expect(yield* Ref.get(h.httpLoads)).toBe(1);
      yield* Queue.offer(warmResume.events, { kind: "snapshot-required" });
      const warmReload = yield* Queue.take(h.subscriptions);
      expect(warmReload.input).toMatchObject({ afterSequence: HTTP_SEQUENCE + 1 });
      expect(yield* Ref.get(h.httpLoads)).toBe(2);
      yield* Queue.offer(warmReload.events, { kind: "synchronized" });
      yield* h.liveAt(HTTP_SEQUENCE + 1);
    }),
  );

  it.effect(
    "buffers opening-session snapshots until initialConfig validates environmentId and discards mismatches",
    () =>
      Effect.gen(function* () {
        const makeOpeningHarness = Effect.fn("test.makeOpeningHarness")(function* (
          initialConfig: RpcSession.RpcSession["initialConfig"],
        ) {
          const subscriptions = yield* Queue.unbounded<{
            readonly input: unknown;
            readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
          }>();
          const saved = yield* Queue.unbounded<OrchestrationV2ShellSnapshot>();
          const client = {
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                  yield* Queue.offer(subscriptions, { input, events });
                  return Stream.fromQueue(events);
                }),
              ),
          } as unknown as WsRpcProtocolClient;
          const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
            Option.some({
              ...session(client),
              initialConfig,
            }),
          );
          const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some({
              ...PREPARED,
              descriptor: FAMILY_DESCRIPTOR,
            }),
          );
          const supervisorState = yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE);
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: supervisorState,
            session: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
            openingSession,
            prepared,
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
            closed: Effect.never,
          } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          const cache = Persistence.EnvironmentCacheStore.of({
            loadShell: () => Effect.succeedNone,
            saveShell: (_environmentId, snapshot) =>
              Queue.offer(saved, snapshot).pipe(Effect.asVoid),
            loadThread: () => Effect.succeedNone,
            saveThread: () => Effect.void,
            removeThread: () => Effect.void,
            loadServerConfig: () => Effect.succeedNone,
            saveServerConfig: () => Effect.void,
            loadVcsRefs: () => Effect.succeedNone,
            saveVcsRefs: () => Effect.void,
            removeVcsRefs: () => Effect.void,
            clearVcsRefs: () => Effect.void,
            clear: () => Effect.void,
          });
          const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
            load: () => Effect.succeedNone,
          });
          const shellState = yield* makeEnvironmentShellState().pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cache),
            Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
          );
          return {
            subscriptions,
            saved,
            shellState,
            openingSession,
            supervisorState,
            client,
          };
        });

        // 1. Wrong environmentId on opening session must not publish or cache rows.
        const wrongConfig = yield* Deferred.make<never>();
        const wrong = yield* makeOpeningHarness(Deferred.await(wrongConfig) as never);
        const wrongSub = yield* Queue.take(wrong.subscriptions);
        expect(wrongSub.input).toEqual({
          ...FAMILY_FLAGS,
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
        yield* Queue.offerAll(wrongSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 99 } },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(wrong.shellState)).snapshot).toEqual(Option.none());
        yield* Deferred.succeed(wrongConfig, {
          ...FAMILY_CONFIG,
          environment: {
            ...FAMILY_CONFIG.environment,
            environmentId: EnvironmentId.make("environment-other"),
          },
        } as never);
        yield* TestClock.adjust("500 millis");
        expect((yield* SubscriptionRef.get(wrong.shellState)).snapshot).toEqual(Option.none());
        expect(yield* Queue.size(wrong.saved)).toBe(0);

        // 2. Descriptor/config mismatch resolved after registration discards stale items and reloads.
        const lateMismatchConfig = yield* Deferred.make<never>();
        const lateMismatch = yield* makeOpeningHarness(Deferred.await(lateMismatchConfig) as never);
        const firstSub = yield* Queue.take(lateMismatch.subscriptions);
        expect(firstSub.input).toEqual({
          ...FAMILY_FLAGS,
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
        yield* Queue.offerAll(firstSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 55 } },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(lateMismatch.shellState)).snapshot).toEqual(
          Option.none(),
        );
        yield* Deferred.succeed(lateMismatchConfig, {
          ...FAMILY_CONFIG,
          environment: {
            ...FAMILY_CONFIG.environment,
            environmentId: TARGET.environmentId,
          },
          shellThreadFamilies: false,
          shellOlderSettled: false,
        } as never);
        const reloadedSub = yield* Queue.take(lateMismatch.subscriptions);
        expect(reloadedSub.input).toEqual({ ...SHELL_WIRE_FLAGS, requestCompletionMarker: true });
        yield* Queue.offerAll(reloadedSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 56 } },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(lateMismatch.shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 56),
          ),
          Stream.runHead,
        );

        // 3. Cancelled opening session whose initialConfig never settles does not block replacement.
        const cancelled = yield* makeOpeningHarness(Effect.never);
        const cancelledSub = yield* Queue.take(cancelled.subscriptions);
        yield* Queue.offerAll(cancelledSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 77 } },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(cancelled.shellState)).snapshot).toEqual(Option.none());
        yield* SubscriptionRef.set(
          cancelled.openingSession,
          Option.some({
            ...session(cancelled.client),
            initialConfig: Effect.succeed({
              ...FAMILY_CONFIG,
              environment: {
                ...FAMILY_CONFIG.environment,
                environmentId: TARGET.environmentId,
              },
            } as never),
          }),
        );
        const replacementSub = yield* Queue.take(cancelled.subscriptions);
        yield* Queue.offerAll(replacementSub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 78 } },
          { kind: "synchronized" },
        ]);
        yield* SubscriptionRef.changes(cancelled.shellState).pipe(
          Stream.filter(
            (state) =>
              state.status === "live" &&
              Option.exists(state.snapshot, (snapshot) => snapshot.snapshotSequence === 78),
          ),
          Stream.runHead,
        );
        // Late `synchronizing` and `ready` state updates for the already-synchronized session
        // must not demote `live` back to `synchronizing`.
        yield* SubscriptionRef.set(cancelled.supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connecting" as const,
          stage: "synchronizing" as const,
        });
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(cancelled.shellState)).status).toBe("live");
        yield* SubscriptionRef.set(cancelled.supervisorState, {
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected" as const,
        });
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(cancelled.shellState)).status).toBe("live");
      }),
  );

  it.effect(
    "advances cursor on synchronized throughSequence without rewriting unchanged rows, ignores enrichment, and never advances past authoritative snapshots or snapshot-required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(RECENT_ORIGIN, 10_000);
        const first = yield* Queue.take(h.subscriptions);
        expect(first.input).toMatchObject({
          afterSequence: 10_000,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        });

        const initialSnapshot = Option.getOrThrow(
          (yield* SubscriptionRef.get(h.shellState)).snapshot,
        );
        expect(initialSnapshot.snapshotSequence).toBe(10_000);

        // Enrichment at 10,900 before completion must not advance the cursor.
        yield* Queue.offer(first.events, {
          kind: "snapshot",
          snapshot: {
            ...initialSnapshot,
            snapshotSequence: 10_900,
            projects: initialSnapshot.projects.map((project) => ({ ...project })),
            threads: [],
            archivedThreads: [],
          },
          resolvedRepositoryIdentityRoots: initialSnapshot.projects.map(
            (project) => project.workspaceRoot,
          ),
        });
        yield* TestClock.adjust("1 millis");
        const afterEnrichment = yield* SubscriptionRef.get(h.shellState);
        expect(afterEnrichment.status).toBe("synchronizing");
        expect(Option.getOrThrow(afterEnrichment.snapshot).snapshotSequence).toBe(10_000);

        // Filtered replay completion marker advances cursor to 10,900 while keeping row references.
        yield* Queue.offer(first.events, { kind: "synchronized", throughSequence: 10_900 });
        const afterFilteredSync = yield* h.liveAt(10_900);
        const syncedSnapshot = Option.getOrThrow(afterFilteredSync.snapshot);
        expect(syncedSnapshot.projects).toBe(initialSnapshot.projects);
        expect(syncedSnapshot.threads).toBe(initialSnapshot.threads);
        expect(syncedSnapshot.archivedThreads).toBe(initialSnapshot.archivedThreads);

        // Unchanged rows must not be rewritten to disk on a cursor-only advance.
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(h.saved)).toBe(0);

        // Reconnect resumes from the advanced 10,900 cursor and ignores a lower throughSequence.
        yield* h.reconnect;
        const second = yield* Queue.take(h.subscriptions);
        expect(second.input).toMatchObject({ afterSequence: 10_900, httpSnapshotFallback: true });
        yield* Queue.offer(second.events, { kind: "synchronized", throughSequence: 10_500 });
        yield* h.liveAt(10_900);

        // Authoritative snapshot in an attempt prevents a higher throughSequence from overriding it.
        yield* h.reconnect;
        const third = yield* Queue.take(h.subscriptions);
        yield* Queue.offerAll(third.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 10_800 } },
          { kind: "synchronized", throughSequence: 11_200 },
        ]);
        yield* h.liveAt(10_800);

        // snapshot-required + trailing synchronized in one batch never advances before fallback.
        yield* h.reconnect;
        const fourth = yield* Queue.take(h.subscriptions);
        yield* Queue.offerAll(fourth.events, [
          { kind: "snapshot-required" },
          { kind: "synchronized", throughSequence: 11_900 },
        ]);
        const fifth = yield* Queue.take(h.subscriptions);
        expect(fifth.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
        expect(fifth.input).not.toHaveProperty("httpSnapshotFallback");
        yield* Queue.offer(fifth.events, { kind: "synchronized" });
        yield* h.liveAt(HTTP_SEQUENCE);
      }),
  );

  it.effect(
    "reloads a full HTTP snapshot after a missing active thread.patched while ignoring stale patches",
    () =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(RECENT_ORIGIN);
        const missingId = ThreadId.make("thread-missing");

        const initial = yield* Queue.take(h.subscriptions);
        expect(initial.input).toMatchObject({
          afterSequence: CACHED_SEQUENCE,
          ...SHELL_WIRE_FLAGS,
        });
        yield* Queue.offer(initial.events, { kind: "synchronized" });
        yield* h.liveAt(CACHED_SEQUENCE);
        expect(yield* Ref.get(h.httpLoads)).toBe(0);

        // Stale patch for an absent thread must not trigger a reload; valid patches still apply.
        yield* Queue.offerAll(initial.events, [
          {
            kind: "thread.patched",
            sequence: CACHED_SEQUENCE,
            location: "active",
            threadId: missingId,
            patch: { title: "Stale ghost" },
          },
          {
            kind: "thread.patched",
            sequence: CACHED_SEQUENCE + 1,
            location: "active",
            threadId: v2ThreadShell.id,
            patch: { title: "Patched title" },
          },
        ]);
        const patchedState = yield* h.liveAt(CACHED_SEQUENCE + 1);
        expect(Option.getOrThrow(patchedState.snapshot).threads[0]?.title).toBe("Patched title");
        expect(yield* Ref.get(h.httpLoads)).toBe(0);
        expect(yield* Queue.size(h.subscriptions)).toBe(0);

        // Live patch for an absent active thread stops cursor advancement and forces a full reload.
        yield* Queue.offerAll(initial.events, [
          {
            kind: "thread.patched",
            sequence: CACHED_SEQUENCE + 2,
            location: "active",
            threadId: missingId,
            patch: { title: "Missing target" },
          },
          { kind: "cursor", sequence: CACHED_SEQUENCE + 3 },
        ]);
        const reloaded = yield* Queue.take(h.subscriptions);
        expect(reloaded.input).toEqual({
          afterSequence: HTTP_SEQUENCE,
          knownProjectIdentities: "identities-1",
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
        expect(yield* Ref.get(h.httpLoads)).toBe(1);
        expect(yield* Queue.take(h.loadOptions)).toEqual({
          omitIdleSubagents: false,
          omitOlderSettled: false,
        });
        yield* Queue.offer(reloaded.events, { kind: "synchronized" });
        const recovered = yield* h.liveAt(HTTP_SEQUENCE);
        expect(recovered.generation).toBeGreaterThan(patchedState.generation);
      }),
  );

  it.effect(
    "invalidates a same-chunk missing thread.patched batch before a following synchronized throughSequence advances the cursor",
    () =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(
          { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          {
            holdLoads: true,
            cachedSequence: 10_000,
            snapshotSequence: 12_000,
            config: FAMILY_CONFIG,
          },
        );

        const initial = yield* Queue.take(h.subscriptions);
        expect(initial.input).toMatchObject({
          afterSequence: 10_000,
          httpSnapshotFallback: true,
          ...SHELL_WIRE_FLAGS,
        });
        const missingId = ThreadId.make("thread-missing-in-replay");
        // Same-chunk [validDelta, missingPatch, synchronized(throughSequence)] must reject the
        // whole batch before synchronized can mark live or advance the cursor past 10_000.
        yield* Queue.offerAll(initial.events, [
          {
            kind: "thread.updated",
            sequence: 10_050,
            location: "active",
            thread: { ...v2ThreadShell, title: "Should not commit before missing patch" },
          },
          {
            kind: "thread.patched",
            sequence: 10_100,
            location: "active",
            threadId: missingId,
            patch: { title: "Missing during replay" },
          },
          { kind: "synchronized", throughSequence: 10_900 },
        ]);
        expect(yield* Queue.take(h.loadOptions)).toEqual(FAMILY_FLAGS);

        // Trailing items on the invalidated attempt must also be dropped while reload is pending.
        yield* Queue.offer(initial.events, { kind: "synchronized", throughSequence: 11_500 });
        yield* TestClock.adjust("1 millis");

        const beforeReload = yield* SubscriptionRef.get(h.shellState);
        expect(beforeReload.status).toBe("synchronizing");
        expect(Option.getOrThrow(beforeReload.snapshot).snapshotSequence).toBe(10_000);
        expect(Option.getOrThrow(beforeReload.snapshot).threads[0]?.title).toBe(
          v2ThreadShell.title,
        );

        yield* h.releaseLoads;
        const reloaded = yield* Queue.take(h.subscriptions);
        expect(reloaded.input).toMatchObject({
          afterSequence: 12_000,
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });
        expect(reloaded.input).not.toHaveProperty("httpSnapshotFallback");
        yield* Queue.offer(reloaded.events, { kind: "synchronized" });
        yield* h.liveAt(12_000);
      }),
  );
});
