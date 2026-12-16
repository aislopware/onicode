import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetShellSnapshotError,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Command,
  WS_METHODS,
  type AuthSessionState,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  makeThreadTriageOutboxStore,
  ThreadTriageOutboxStorageError,
  ThreadTriageOutboxStore,
} from "../platform/threadTriageOutboxStore.ts";
import { createProviderSessionEnvironmentAtoms } from "./providerSession.ts";
import { runAtomCommand } from "./runtime.ts";
import type { EnvironmentShellState, EnvironmentShellStatus } from "./shell.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import * as ThreadCommandQueue from "./threadCommandQueue.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import * as EnvironmentThreads from "./environmentThreads.ts";
import type * as ThreadHistoryController from "./threadHistoryController.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: () => grantedSession }),
}));
const grantedSession = Atom.make(
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: { policy: "remote-reachable", bootstrapMethods: [] },
    scopes: [AuthOrchestrationOperateScope, AuthProvidersManageScope],
  }),
);

const ENVIRONMENT_ID = EnvironmentId.make("remote");
const THREAD_ID = ThreadId.make("thread");
const NOW = DateTime.makeUnsafe("2026-09-12T10:00:00.000Z");
const FUTURE = DateTime.makeUnsafe("2099-01-01T00:00:00.000Z");
const SNAPSHOT: OrchestrationV2ShellSnapshot = {
  snapshotSequence: 1,
  schemaVersion: 2,
  archivedThreads: [],
  projects: [],
  threads: [
    {
      id: THREAD_ID,
      projectId: ProjectId.make("project"),
      title: "Remote thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: ProviderInstanceId.make("codex"),
      lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      itemCount: 0,
      visibleItemCount: 0,
      deletedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      pullRequests: [],
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
    },
  ],
};

let randomCalls = 0;

const makeHarness = Effect.fn("TestThreadCommands.makeHarness")(function* (options?: {
  readonly loadEarlier?: () => Effect.Effect<ThreadHistoryController.ThreadHistoryLoadEarlierResult>;
  readonly reconcilePendingWork?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly client?: Record<string, unknown>;
  readonly connected?: boolean;
  /** Shared between harnesses to stand in for a restart. */
  readonly storage?: { value: string | null; onRead?: () => void; failNextReads?: number };
  /** Another tab's writes to `storage`. */
  readonly changes?: Stream.Stream<void>;
  readonly family?: (input: {
    threadId: ThreadId;
  }) => Effect.Effect<OrchestrationV2ThreadFamily, OrchestrationV2GetShellSnapshotError>;
  readonly rowSequence?: (
    snapshot: OrchestrationV2ShellSnapshot,
    threadId: ThreadId,
  ) => number | undefined;
}) {
  const requests = yield* Queue.unbounded<{
    command: OrchestrationV2Command;
    reply: Deferred.Deferred<{ sequence: number }, Error>;
  }>();
  const reconciled = yield* Queue.unbounded<ThreadId>();
  const liveSession = Option.some({
    client: {
      [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: OrchestrationV2Command) =>
        Effect.gen(function* () {
          const reply = yield* Deferred.make<{ sequence: number }, Error>();
          yield* Queue.offer(requests, { command, reply });
          return yield* Deferred.await(reply);
        }),
      [ORCHESTRATION_V2_WS_METHODS.getThreadFamily]: (input: { threadId: ThreadId }) =>
        options?.family?.(input) ?? Effect.die("unused"),
      ...options?.client,
    },
  } as unknown as RpcSession);
  const session = yield* SubscriptionRef.make(
    options?.connected === false ? Option.none<RpcSession>() : liveSession,
  );
  const connectionFollowed = yield* Deferred.make<void>();
  const connection = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
  });
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      connectionId: "test",
    }),
    state: connection,
    session,
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const storage = options?.storage ?? { value: null };
  const store = makeThreadTriageOutboxStore(
    (next) =>
      Effect.suspend(() => {
        if ((storage.failNextReads ?? 0) > 0) {
          storage.failNextReads = (storage.failNextReads ?? 1) - 1;
          return Effect.fail(new ThreadTriageOutboxStorageError({ cause: "unavailable" }));
        }
        return Effect.sync(() => {
          const updated = next(storage.value);
          if (updated !== null) {
            storage.value = updated;
          } else {
            storage.onRead?.();
          }
        });
      }),
    options?.changes,
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(SNAPSHOT),
  );
  const rawShellSnapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null | undefined>(undefined),
  );
  const statusAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellStatus>(options?.connected === false ? "cached" : "live"),
  );
  const history = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellState["commandHistory"]>(undefined),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  // The environment's shell as the tests set it through the atoms above.
  const shellChanges = (environmentId: EnvironmentId) =>
    AtomRegistry.toStream(
      registry,
      Atom.make((get) => {
        const rawOverride = get(rawShellSnapshotAtom(environmentId));
        const shellSnapshot =
          rawOverride === undefined ? get(snapshotAtom(environmentId)) : rawOverride;
        return {
          ...EnvironmentShells.EMPTY_SHELL_STATE,
          snapshot: Option.fromNullishOr(shellSnapshot),
          status: get(statusAtom(environmentId)),
          ...Option.match(Option.fromUndefinedOr(get(history(environmentId))), {
            onNone: () => ({}),
            onSome: (commandHistory) => ({ commandHistory }),
          }),
        };
      }),
    );
  const shells = EnvironmentShells.EnvironmentShells.of({
    changes: shellChanges,
  });
  const runtime = Atom.runtime(
    ThreadCommandQueue.layer.pipe(
      Layer.provide(Layer.succeed(EnvironmentShells.EnvironmentShells, shells)),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_environmentId, effect) =>
              Effect.provideService(
                effect,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ),
            followStream: (_environmentId, stream) =>
              Stream.provideService(
                stream,
                EnvironmentSupervisor.EnvironmentSupervisor,
                supervisor,
              ).pipe(Stream.onStart(Deferred.succeed(connectionFollowed, undefined))),
          } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            SecureRandom.SecureRandom,
            // Distinct per call, so a resend under a fresh command id would show.
            SecureRandom.make((size) => new Uint8Array(size).fill(++randomCalls % 256)),
          ),
          Layer.succeed(ThreadTriageOutboxStore, store),
          Layer.succeed(
            EnvironmentThreads.EnvironmentThreads,
            EnvironmentThreads.EnvironmentThreads.of({
              changes: () => Stream.die("unused"),
              loadEarlier: () => options?.loadEarlier?.() ?? Effect.die("unused"),
              reconcilePendingWork: ({ threadId }) =>
                options?.reconcilePendingWork?.(threadId) ?? Queue.offer(reconciled, threadId),
            }),
          ),
        ),
      ),
    ),
  );
  const commands = createThreadEnvironmentAtoms(
    runtime,
    snapshotAtom,
    history,
    options?.rowSequence,
  );
  const visibleAtom = commands.snapshotAtom(ENVIRONMENT_ID);
  registry.mount(visibleAtom);
  const pendingSyncAtom = commands.pendingSyncAtom(ENVIRONMENT_ID);
  registry.mount(pendingSyncAtom);
  const queuedEntriesAtom = Atom.map(
    runtime.atom(
      Stream.unwrap(
        Effect.map(ThreadCommandQueue.ThreadCommandQueue, (queue) => queue.queued(ENVIRONMENT_ID)),
      ),
      { initialValue: [] },
    ),
    (result) => AsyncResult.getOrElse(result, () => []),
  );
  registry.mount(queuedEntriesAtom);
  const reconnect = (status: EnvironmentShellStatus = "live") =>
    SubscriptionRef.set(session, liveSession).pipe(
      Effect.andThen(Effect.sync(() => registry.set(statusAtom(ENVIRONMENT_ID), status))),
    );
  return {
    registry,
    runtime,
    commands,
    snapshotAtom,
    rawShellSnapshotAtom,
    statusAtom,
    history,
    visibleAtom,
    pendingSyncAtom,
    queuedEntriesAtom,
    reconnect,
    store,
    requests,
    reconciled,
    connection,
    connectionFollowed,
  };
});

describe("MCP sign-in notices", () => {
  it.effect("follow a sign-in and sign-out made from /mcp", () =>
    Effect.gen(function* () {
      const { registry, runtime, commands } = yield* makeHarness({
        client: {
          [WS_METHODS.providerSessionMcpServerAction]: (input: { server: string }) =>
            Effect.succeed(
              input.server.startsWith("browser") ? { authUrl: "https://auth.test" } : {},
            ),
          [WS_METHODS.providerSessionMcpOAuthCallback]: () => Effect.void,
          [WS_METHODS.providerSessionMcpServers]: () =>
            Effect.succeed({
              servers: [
                { name: "browser-local", status: "connected", tools: [] },
                { name: "jira", status: "needs-auth", tools: [] },
              ],
            }),
        },
      });
      const session = createProviderSessionEnvironmentAtoms(runtime);
      const signedIn = (server: string) =>
        registry.get(
          commands.mcpSignedInAtom(ENVIRONMENT_ID, { threadId: THREAD_ID, server, noticeAt: 0 }),
        );
      const succeeds = (run: () => Promise<{ readonly _tag: string }>) =>
        Effect.promise(run).pipe(Effect.map((result) => expect(result._tag).toBe("Success")));
      const act = (server: string, action: "authenticate" | "clear-auth") =>
        succeeds(() =>
          runAtomCommand(registry, session.mcpServerAction, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, server, action },
          }),
        );

      yield* act("linear", "authenticate");
      expect(signedIn("linear")).toBe(true);
      yield* act("linear", "clear-auth");
      expect(signedIn("linear")).toBe(false);

      // Waiting on the browser is not signed in yet; the pasted callback finishes it.
      yield* act("browser", "authenticate");
      expect(signedIn("browser")).toBe(false);
      yield* succeeds(() =>
        runAtomCommand(registry, session.mcpOAuthCallback, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, server: "browser", callbackUrl: "http://localhost/cb" },
        }),
      );
      expect(signedIn("browser")).toBe(true);

      // A browser that reaches the provider's own callback finishes it; the list shows it connected.
      yield* act("browser-local", "authenticate");
      expect(signedIn("browser-local")).toBe(false);
      // Another client cleared jira's sign-in; the list shows it needs auth again.
      yield* act("jira", "authenticate");
      expect(signedIn("jira")).toBe(true);
      yield* AtomRegistry.getResult(
        registry,
        session.mcpServers({ environmentId: ENVIRONMENT_ID, input: { threadId: THREAD_ID } }),
        { suspendOnWaiting: true },
      );
      expect([signedIn("browser-local"), signedIn("jira")]).toEqual([true, false]);
    }),
  );
});

describe("history loading", () => {
  it.effect("sends a message on the thread while earlier history is loading", () =>
    Effect.gen(function* () {
      const historyStarted = yield* Deferred.make<void>();
      const historyReply =
        yield* Deferred.make<ThreadHistoryController.ThreadHistoryLoadEarlierResult>();
      const h = yield* makeHarness({
        loadEarlier: () =>
          Deferred.succeed(historyStarted, undefined).pipe(
            Effect.andThen(Deferred.await(historyReply)),
          ),
      });
      yield* Effect.addFinalizer(() => Deferred.succeed(historyReply, { _tag: "loaded" }));
      const history = yield* Effect.forkChild(
        Effect.exit(
          h.commands.loadEarlierHistory.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID },
          }),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(historyStarted);
      const send = yield* Effect.forkChild(
        Effect.exit(
          h.commands.startTurn.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: {
              threadId: THREAD_ID,
              message: {
                messageId: MessageId.make("message"),
                role: "user",
                text: "Send while history loads",
                attachments: [],
              },
              runtimeMode: "full-access",
              interactionMode: "default",
              dispatchMode: "start",
            },
          }),
        ),
        { startImmediately: true },
      );
      // Dispatched after Send on another thread, so it arrives first only if Send is queued.
      const controlThreadId = ThreadId.make("control-thread");
      const control = yield* Effect.forkChild(
        Effect.exit(
          h.commands.interruptTurn.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: controlThreadId, runId: RunId.make("control-run") },
          }),
        ),
        { startImmediately: true },
      );
      const first = yield* Queue.take(h.requests);
      yield* Deferred.succeed(first.reply, { sequence: 1 });
      yield* Deferred.succeed(historyReply, { _tag: "loaded" });
      const second = yield* Queue.take(h.requests);
      yield* Deferred.succeed(second.reply, { sequence: 2 });
      const results = yield* Fiber.joinAll([history, send, control]);

      expect(first.command).toMatchObject({ type: "message.dispatch", threadId: THREAD_ID });
      expect(second.command).toMatchObject({ type: "run.interrupt", threadId: controlThreadId });
      expect(results.map((value) => value._tag)).toEqual(["Success", "Success", "Success"]);
    }),
  );
});

describe("interrupt turn", () => {
  // A stale cached item has nothing left to interrupt, so the server can reject Stop.
  it.effect("reconciles pending work when the server rejects the interrupt", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const result = yield* Effect.forkChild(
        Effect.exit(
          h.commands.interruptTurn.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID, runId: RunId.make("finished-run") },
          }),
        ),
        { startImmediately: true },
      );
      const request = yield* Queue.take(h.requests);
      expect(request.command.type).toBe("run.interrupt");
      yield* Deferred.fail(request.reply, new Error("Run is not interruptible"));
      expect((yield* Fiber.join(result))._tag).toBe("Failure");
      expect(yield* Queue.take(h.reconciled)).toBe(THREAD_ID);
    }),
  );

  // Mirrors the thread state's handler: the lookup runs in the thread's scope and is joined.
  const stopWithBlockedLookup = Effect.fn("stopWithBlockedLookup")(function* () {
    const threadScope = yield* Scope.make();
    const asked = yield* Deferred.make<void>();
    const h = yield* makeHarness({
      reconcilePendingWork: () =>
        Deferred.succeed(asked, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.forkIn(threadScope),
          Effect.flatMap(Fiber.join),
        ),
    });
    const result = yield* Effect.forkChild(
      Effect.exit(
        h.commands.interruptTurn.run(h.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: THREAD_ID, runId: RunId.make("running-run") },
        }),
      ),
      { startImmediately: true },
    );
    const request = yield* Queue.take(h.requests);
    yield* Deferred.succeed(request.reply, { sequence: 1 });
    yield* Deferred.await(asked);
    return { threadScope, result };
  });

  it.effect("resolves Stop without waiting for the pending work lookup", () =>
    Effect.gen(function* () {
      const { threadScope, result } = yield* stopWithBlockedLookup();
      expect((yield* Fiber.join(result))._tag).toBe("Success");
      yield* Scope.close(threadScope, Exit.void);
    }),
  );
});

describe("remote thread lifecycle commands", () => {
  const actions = [
    ["settle", {}, { settledOverride: "settled", pinnedAt: null, snoozedUntil: null }],
    ["unsettle", { reason: "user" }, { settledOverride: "active", settledAt: null }],
    ["snooze", { snoozedUntil: "2099-01-01T00:00:00.000Z" }, { snoozedUntil: FUTURE }],
    ["unsnooze", { reason: "user" }, { snoozedUntil: null, snoozedAt: null }],
    ["pin", { orderKey: "a" }, { pinnedAt: expect.any(Object), pinOrderKey: "a" }],
    ["unpin", {}, { pinnedAt: null, pinOrderKey: null }],
    ["setAutoSettle", { enabled: false }, { autoSettleDisabledAt: expect.any(Object) }],
    ["reorderPin", { orderKey: "b" }, { pinOrderKey: "b" }],
    ["reorderActive", { orderKey: "b" }, { activeOrderKey: "b" }],
  ] as const;

  it.effect.each(actions)(
    "shows %s before a delayed remote reply and rolls back a rejection",
    ([action, input, expected]) =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        const initial = {
          ...SNAPSHOT,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              ...(action === "unsettle" || action === "pin"
                ? { settledOverride: "settled" as const, settledAt: NOW }
                : {}),
              ...(action === "unsnooze" || action === "settle" || action === "pin"
                ? { snoozedUntil: FUTURE, snoozedAt: NOW }
                : {}),
              ...(action === "unpin" || action === "settle"
                ? { pinnedAt: NOW, pinOrderKey: "a" }
                : {}),
            },
          ],
        };
        h.registry.set(source, initial);
        const result = yield* Effect.forkChild(
          Effect.exit(
            h.commands[action].run(h.registry, {
              environmentId: ENVIRONMENT_ID,
              input: {
                threadId: THREAD_ID,
                commandId: CommandId.make(action),
                reason: "user",
                enabled: false,
                orderKey: "a",
                snoozedUntil: "2099-01-01T00:00:00.000Z",
                ...input,
              },
            }),
          ),
          { startImmediately: true },
        );
        expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(expected);
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(source)).toBe(initial);
        yield* Deferred.fail(request.reply, new Error("Remote rejected the action"));
        expect((yield* Fiber.join(result))._tag).toBe("Failure");
        expect(h.registry.get(h.visibleAtom)).toBe(initial);
      }),
  );

  it.effect(
    "optimistically advances visit and rewinds markUnread without holding pendingThreadIdsAtom",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        const completedAt = DateTime.makeUnsafe("2026-09-12T10:05:00.000Z");
        const initial = {
          ...SNAPSHOT,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              status: "completed" as const,
              latestRunCompletedAt: completedAt,
              lastVisitedAt: null,
            },
          ],
        };
        h.registry.set(source, initial);

        // Optimistic visit advances lastVisitedAt immediately and rolls back cleanly on failure.
        const failedVisit = yield* Effect.forkChild(
          Effect.exit(
            h.commands.visit.run(h.registry, {
              environmentId: ENVIRONMENT_ID,
              input: { threadId: THREAD_ID, visitedAt: DateTime.formatIso(completedAt) },
            }),
          ),
          { startImmediately: true },
        );
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.lastVisitedAt).toEqual(completedAt);
        expect(h.registry.get(h.commands.pendingThreadIdsAtom(ENVIRONMENT_ID)).has(THREAD_ID)).toBe(
          false,
        );
        const unconfirmedVisitAtom = h.commands.hasUnconfirmedVisitAtom({
          environmentId: ENVIRONMENT_ID,
          threadId: THREAD_ID,
        });
        expect(h.registry.get(unconfirmedVisitAtom)).toBe(true);
        const visitReq = yield* Queue.take(h.requests);
        yield* Deferred.fail(visitReq.reply, new Error("Disconnected"));
        expect((yield* Fiber.join(failedVisit))._tag).toBe("Failure");
        expect(h.registry.get(unconfirmedVisitAtom)).toBe(false);
        expect(h.registry.get(h.visibleAtom)).toBe(initial);

        // Successful visit clears hasUnconfirmedVisitAtom on ack even before snapshot catches up.
        const okVisit = yield* Effect.forkChild(
          Effect.exit(
            h.commands.visit.run(h.registry, {
              environmentId: ENVIRONMENT_ID,
              input: { threadId: THREAD_ID, visitedAt: DateTime.formatIso(completedAt) },
            }),
          ),
          { startImmediately: true },
        );
        expect(h.registry.get(unconfirmedVisitAtom)).toBe(true);
        const okVisitReq = yield* Queue.take(h.requests);
        yield* Deferred.succeed(okVisitReq.reply, { sequence: 2 });
        expect((yield* Fiber.join(okVisit))._tag).toBe("Success");
        expect(h.registry.get(unconfirmedVisitAtom)).toBe(false);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.lastVisitedAt).toEqual(completedAt);

        // Successful visit holds until the server snapshot catches up, then markUnread rewinds it immediately.
        const visitedSnapshot = {
          ...initial,
          snapshotSequence: 2,
          threads: [{ ...initial.threads[0]!, lastVisitedAt: completedAt }],
        };
        h.registry.set(source, visitedSnapshot);
        const beforeRowActions = h.registry.get(h.commands.rowActionsAtom(ENVIRONMENT_ID));
        const markUnread = yield* Effect.forkChild(
          Effect.exit(
            h.commands.markUnread.run(h.registry, {
              environmentId: ENVIRONMENT_ID,
              input: { threadId: THREAD_ID },
            }),
          ),
          { startImmediately: true },
        );
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.lastVisitedAt).toEqual(
          DateTime.subtract(completedAt, { milliseconds: 1 }),
        );
        expect(h.registry.get(h.commands.rowActionsAtom(ENVIRONMENT_ID))).toBe(
          beforeRowActions + 1,
        );
        expect(h.registry.get(h.commands.pendingThreadIdsAtom(ENVIRONMENT_ID)).has(THREAD_ID)).toBe(
          false,
        );
        const unreadReq = yield* Queue.take(h.requests);
        yield* Deferred.succeed(unreadReq.reply, { sequence: 3 });
        expect((yield* Fiber.join(markUnread))._tag).toBe("Success");
      }),
  );

  it.effect.each(["early", "late", "resume"])("shows restored placement after %s", (when) =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const source = h.snapshotAtom(ENVIRONMENT_ID);
        h.registry.set(source, { ...SNAPSHOT, snapshotSequence: 10 });
        const settle = yield* Effect.forkChild(
          h.commands.settle.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID },
          }),
          { startImmediately: true },
        );
        const request = yield* Queue.take(h.requests);
        expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("settled");
        if (when === "late") h.registry.set(source, SNAPSHOT);
        yield* Deferred.succeed(request.reply, { sequence: 11 });
        yield* Fiber.join(settle);

        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "synchronizing");
        if (when !== "resume") h.registry.set(source, SNAPSHOT);
        else h.registry.set(h.history(ENVIRONMENT_ID), { synchronizedSession: {} as RpcSession });
        h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live");

        // The queue drops the rewound update once it reads the shell change.
        yield* waitFor(
          h.registry,
          h.visibleAtom,
          (visible) => visible?.threads[0]?.settledOverride === null,
        );
      }),
    ),
  );

  it.effect("keeps the preview after acknowledgement until the matching shell update arrives", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const result = yield* Effect.forkChild(
        Effect.exit(
          h.commands.settle.run(h.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID },
          }),
        ),
        { startImmediately: true },
      );
      const request = yield* Queue.take(h.requests);
      yield* Deferred.succeed(request.reply, { sequence: 3 });
      expect((yield* Fiber.join(result))._tag).toBe("Success");
      const changed = {
        ...SNAPSHOT,
        snapshotSequence: 2,
        threads: [{ ...SNAPSHOT.threads[0]!, title: "Renamed remotely" }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), changed);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject({
        title: "Renamed remotely",
        settledOverride: "settled",
      });
      const confirmed = {
        ...changed,
        snapshotSequence: 3,
        threads: [
          {
            ...changed.threads[0]!,
            settledOverride: "settled" as const,
            settledAt: DateTime.makeUnsafe("2026-09-12T12:00:00.000Z"),
          },
        ],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), confirmed);
      expect(h.registry.get(h.visibleAtom)).toBe(confirmed);
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), { ...SNAPSHOT, snapshotSequence: 4 });
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBeNull();
    }),
  );
});

const waitFor = <A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  done: (value: A) => boolean,
) =>
  Effect.callback<void>((resume) => {
    if (done(registry.get(atom))) return resume(Effect.void);
    const unsubscribe = registry.subscribe(atom, (value) => {
      if (!done(value)) return;
      unsubscribe();
      resume(Effect.void);
    });
    return Effect.sync(unsubscribe);
  });

// regression: #24532 settle and snooze while the thread's machine is offline
describe("settle and snooze while the environment is offline", () => {
  type Harness = Effect.Success<ReturnType<typeof makeHarness>>;
  const target = { environmentId: ENVIRONMENT_ID, input: { threadId: THREAD_ID } };
  const snooze = {
    environmentId: ENVIRONMENT_ID,
    input: { threadId: THREAD_ID, snoozedUntil: "2099-01-01T00:00:00.000Z" },
  };
  const undo = {
    environmentId: ENVIRONMENT_ID,
    input: { threadId: THREAD_ID, reason: "user" as const },
  };
  const queued = (h: Harness) => h.store.update((stored) => stored);
  const nothingPending = (h: Harness) =>
    Effect.all([
      waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.size === 0),
      waitFor(h.registry, h.queuedEntriesAtom, (entries) => entries.length === 0),
    ]);
  /** Commands on one thread go out in order, so this one arrives first only if no other was sent. */
  const expectNothingSent = Effect.fn("expectNothingSent")(function* (h: Harness) {
    const pin = yield* Effect.forkChild(
      h.commands.pin.run(h.registry, {
        environmentId: ENVIRONMENT_ID,
        input: { threadId: THREAD_ID, orderKey: "a" },
      }),
      { startImmediately: true },
    );
    const request = yield* Queue.take(h.requests);
    expect(request.command.type).toBe("thread.pin");
    yield* Deferred.succeed(request.reply, { sequence: 9 });
    yield* Fiber.join(pin);
  });

  it.effect.each([
    ["settle", { settledOverride: "settled" }],
    ["snooze", { snoozedUntil: FUTURE }],
  ] as const)("shows a %s at once and sends it once the shell is live", ([action, shown]) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      const run =
        action === "settle"
          ? h.commands.settle.run(h.registry, target)
          : h.commands.snooze.run(h.registry, snooze);
      expect(Exit.isSuccess(yield* Effect.exit(run))).toBe(true);
      expect(h.registry.get(h.visibleAtom)?.threads[0]).toMatchObject(shown);
      expect([...h.registry.get(h.pendingSyncAtom)]).toEqual([THREAD_ID]);
      const entries = yield* queued(h);
      expect(entries).toHaveLength(1);

      yield* h.reconnect();
      const request = yield* Queue.take(h.requests);
      expect(request.command).toMatchObject({
        type: `thread.${action}`,
        threadId: THREAD_ID,
        commandId: entries[0]!.commandId,
      });
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* nothingPending(h);
      expect(yield* queued(h)).toEqual([]);
      yield* expectNothingSent(h);
    }),
  );

  it.effect.each([
    ["new work arrived", {}, { latestRunId: RunId.make("run-2"), itemCount: 3 }],
    [
      "the pinned thread was reordered",
      { pinnedAt: NOW, pinOrderKey: "g" },
      { pinnedAt: NOW, pinOrderKey: "t" },
    ],
    ["the active thread was reordered", { activeOrderKey: "g" }, { activeOrderKey: "t" }],
  ] as const)("drops a queued settle when %s on the server meanwhile", ([, before, after]) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), {
        ...SNAPSHOT,
        threads: [{ ...SNAPSHOT.threads[0]!, ...before }],
      });
      yield* Effect.exit(h.commands.settle.run(h.registry, target));
      expect(yield* queued(h)).toHaveLength(1);
      yield* h.reconnect("synchronizing");
      const changed = {
        ...SNAPSHOT,
        snapshotSequence: 5,
        threads: [{ ...SNAPSHOT.threads[0]!, ...after }],
      };
      h.registry.set(h.snapshotAtom(ENVIRONMENT_ID), changed);
      h.registry.set(h.statusAtom(ENVIRONMENT_ID), "live");
      yield* nothingPending(h);
      expect(yield* queued(h)).toEqual([]);
      expect(h.registry.get(h.visibleAtom)).toBe(changed);
      yield* expectNothingSent(h);
    }),
  );

  it.effect("un-settling a queued settle cancels it without contacting the server", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ connected: false });
      yield* Effect.exit(h.commands.settle.run(h.registry, target));
      // The undo plan stops here: the server never cleared the placement or snooze.
      expect(yield* h.commands.unsettle.run(h.registry, undo)).toMatchObject({
        cancelledOnDevice: true,
      });
      expect(h.registry.get(h.pendingSyncAtom).size).toBe(0);
      expect(yield* queued(h)).toEqual([]);
      expect(h.registry.get(h.visibleAtom)).toBe(SNAPSHOT);
      yield* h.reconnect();
      yield* expectNothingSent(h);
    }),
  );

  it.effect("sends a settle queued before a restart", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const before = yield* makeHarness({ connected: false, storage });
      yield* Effect.exit(before.commands.settle.run(before.registry, target));
      const [entry] = yield* queued(before);

      const h = yield* makeHarness({ connected: false, storage });
      yield* waitFor(h.registry, h.pendingSyncAtom, (threads) => threads.has(THREAD_ID));
      expect(h.registry.get(h.visibleAtom)?.threads[0]?.settledOverride).toBe("settled");
      yield* h.reconnect();
      const request = yield* Queue.take(h.requests);
      expect(request.command).toMatchObject({
        type: "thread.settle",
        commandId: entry!.commandId,
      });
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* nothingPending(h);
    }),
  );

  it.effect(
    "does not overlay or mark pendingSync for a stale cross-tab settle on a live shell",
    () =>
      Effect.gen(function* () {
        let onLiveRead: (() => void) | undefined;
        const storage = {
          value: null as string | null,
          onRead: () => onLiveRead?.(),
        };
        const changes = yield* Queue.unbounded<void>();
        const olderSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              status: "completed",
              latestRunId: RunId.make("run-1"),
              itemCount: 2,
            },
          ],
        };
        const newerSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              status: "completed",
              latestRunId: RunId.make("run-2"),
              itemCount: 4,
            },
          ],
        };

        const liveTab = yield* makeHarness({
          connected: true,
          storage,
          changes: Stream.fromQueue(changes),
        });
        liveTab.registry.set(liveTab.snapshotAtom(ENVIRONMENT_ID), newerSnapshot);
        let sawStaleSettle = false;
        const unsubscribe = liveTab.registry.subscribe(liveTab.visibleAtom, (snapshot) => {
          if (snapshot?.threads[0]?.settledOverride === "settled") sawStaleSettle = true;
        });
        try {
          expect(liveTab.registry.get(liveTab.visibleAtom)?.threads[0]?.settledOverride).toBeNull();
          expect(yield* queued(liveTab)).toEqual([]);

          const offlineTab = yield* makeHarness({ connected: false, storage });
          offlineTab.registry.set(offlineTab.snapshotAtom(ENVIRONMENT_ID), olderSnapshot);
          yield* Effect.exit(offlineTab.commands.settle.run(offlineTab.registry, target));
          expect(yield* queued(offlineTab)).toHaveLength(1);

          const liveRead = yield* Deferred.make<void>();
          onLiveRead = () => {
            Deferred.doneUnsafe(liveRead, Exit.void);
          };
          yield* Queue.offer(changes, undefined);
          yield* Deferred.await(liveRead);
          onLiveRead = undefined;
          expect(sawStaleSettle).toBe(false);
          expect(liveTab.registry.get(liveTab.visibleAtom)?.threads[0]?.settledOverride).toBeNull();
          expect(liveTab.registry.get(liveTab.pendingSyncAtom).has(THREAD_ID)).toBe(false);
          yield* expectNothingSent(liveTab);
        } finally {
          unsubscribe();
        }
      }),
  );

  it.effect("a live tab sends a settle another tab queued offline", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null };
      const changes = yield* Queue.unbounded<void>();
      const pulls = yield* Queue.unbounded<void>();
      // The next change is pulled only once the last one is handled.
      const live = yield* makeHarness({
        storage,
        changes: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
        ),
      });
      const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
      yield* Queue.take(pulls);
      const offline = yield* makeHarness({ connected: false, storage });
      yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
      const [entry] = yield* queued(offline);

      yield* changed;
      const request = yield* Queue.take(live.requests);
      expect(request.command).toMatchObject({
        type: "thread.settle",
        commandId: entry!.commandId,
      });
      // A change with nothing new leaves the send in flight alone.
      yield* changed;
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* nothingPending(live);
      yield* expectNothingSent(live);
    }),
  );

  it.effect("recovers cross-tab replay on storage changes after an initial live read error", () =>
    Effect.gen(function* () {
      const storage = { value: null as string | null, failNextReads: 1 };
      const changes = yield* Queue.unbounded<void>();
      const pulls = yield* Queue.unbounded<void>();
      const live = yield* makeHarness({
        storage,
        changes: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
        ),
      });
      const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
      yield* Queue.take(pulls);
      const offline = yield* makeHarness({ connected: false, storage });
      yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
      const [entry] = yield* queued(offline);

      yield* changed;
      const request = yield* Queue.take(live.requests);
      expect(request.command).toMatchObject({
        type: "thread.settle",
        commandId: entry!.commandId,
      });
      yield* Deferred.succeed(request.reply, { sequence: 2 });
      yield* nothingPending(live);
      yield* expectNothingSent(live);
    }),
  );

  it.effect("drains a second cross-tab entry without interrupting an in-flight replay send", () =>
    Effect.gen(function* () {
      const secondThreadId = ThreadId.make("thread-2");
      const twoThreadsSnapshot: OrchestrationV2ShellSnapshot = {
        ...SNAPSHOT,
        threads: [
          SNAPSHOT.threads[0]!,
          {
            ...SNAPSHOT.threads[0]!,
            id: secondThreadId,
            title: "Second thread",
            lineage: {
              rootThreadId: secondThreadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
          },
        ],
      };
      const storage = { value: null as string | null };
      const changes = yield* Queue.unbounded<void>();
      const pulls = yield* Queue.unbounded<void>();
      const live = yield* makeHarness({
        storage,
        changes: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
        ),
      });
      live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), twoThreadsSnapshot);
      const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
      yield* Queue.take(pulls);

      const offline = yield* makeHarness({ connected: false, storage });
      offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), twoThreadsSnapshot);

      yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
      const [firstEntry] = yield* queued(offline);

      yield* changed;
      const firstRequest = yield* Queue.take(live.requests);
      expect(firstRequest.command).toMatchObject({
        type: "thread.settle",
        threadId: THREAD_ID,
        commandId: firstEntry!.commandId,
      });

      // While the first send is still in flight, another tab queues a second thread's settle.
      yield* Effect.exit(
        offline.commands.settle.run(offline.registry, {
          environmentId: ENVIRONMENT_ID,
          input: { threadId: secondThreadId },
        }),
      );
      const entriesAfterSecond = yield* queued(offline);
      const secondEntry = entriesAfterSecond.find((entry) => entry.threadId === secondThreadId);
      expect(secondEntry).toBeDefined();

      yield* changed;
      // Completing the first send must NOT resend the first command; the next request must be the second thread.
      yield* Deferred.succeed(firstRequest.reply, { sequence: 2 });
      const secondRequest = yield* Queue.take(live.requests);
      expect(secondRequest.command).toMatchObject({
        type: "thread.settle",
        threadId: secondThreadId,
        commandId: secondEntry!.commandId,
      });
      yield* Deferred.succeed(secondRequest.reply, { sequence: 3 });
      yield* nothingPending(live);
      expect(yield* queued(live)).toEqual([]);
      yield* expectNothingSent(live);
    }),
  );

  it.effect(
    "does not discard a newer offline entry on a lagging live tab and replays once the snapshot catches up",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        const laggingSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              status: "completed",
              latestRunId: RunId.make("run-1"),
              itemCount: 2,
            },
          ],
        };
        const newerSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 5,
          threads: [
            {
              ...SNAPSHOT.threads[0]!,
              status: "completed",
              latestRunId: RunId.make("run-2"),
              itemCount: 4,
            },
          ],
        };

        const live = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
        });
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), laggingSnapshot);
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        const offline = yield* makeHarness({ connected: false, storage });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), newerSnapshot);
        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        const [entry] = yield* queued(offline);
        expect(entry).toBeDefined();

        yield* changed;
        // Lagging live tab must neither send against the old snapshot nor delete the newer entry.
        yield* expectNothingSent(live);
        expect(yield* queued(live)).toHaveLength(1);

        // Once the live tab catches up to the entry's snapshot sequence, it replays automatically.
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), newerSnapshot);
        const request = yield* Queue.take(live.requests);
        expect(request.command).toMatchObject({
          type: "thread.settle",
          threadId: THREAD_ID,
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(request.reply, { sequence: 6 });
        yield* nothingPending(live);
        expect(yield* queued(live)).toEqual([]);
      }),
  );

  it.effect(
    "keeps active replay tracking intact after a stale family read retries within the same pass",
    () =>
      Effect.gen(function* () {
        const secondThreadId = ThreadId.make("thread-2");
        const secondThread = {
          ...SNAPSHOT.threads[0]!,
          id: secondThreadId,
          title: "Second thread",
          lineage: {
            rootThreadId: secondThreadId,
            parentThreadId: null,
            relationshipToParent: null,
          },
        };
        const storage = { value: null as string | null };
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        let familyCalls = 0;
        const firstFamilyReply = yield* Deferred.make<
          OrchestrationV2ThreadFamily,
          OrchestrationV2GetShellSnapshotError
        >();
        const familyStarted = yield* Deferred.make<void>();
        const live = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
          family: () => {
            familyCalls++;
            if (familyCalls === 1) {
              return Deferred.succeed(familyStarted, undefined).pipe(
                Effect.andThen(Deferred.await(firstFamilyReply)),
              );
            }
            return Effect.succeed({
              snapshotSequence: 3,
              threads: [SNAPSHOT.threads[0]!],
            });
          },
        });
        // Live tab trimmed THREAD_ID into olderSettled; offline tab still has both threads.
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [secondThread],
          olderSettled: {
            before: "2026-09-12T00:00:00.000Z",
            asOfSequence: 2,
            counts: [{ projectId: ProjectId.make("project"), count: 1 }],
          },
        });
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        const offline = yield* makeHarness({ connected: false, storage });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [SNAPSHOT.threads[0]!, secondThread],
        });
        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        const [firstEntry] = yield* queued(offline);

        yield* changed;
        yield* Deferred.await(familyStarted);
        // Shell advances while readFamily is in flight, forcing an in-loop retry on replay.
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 3,
          threads: [secondThread],
          olderSettled: {
            before: "2026-09-12T00:00:00.000Z",
            asOfSequence: 3,
            counts: [{ projectId: ProjectId.make("project"), count: 1 }],
          },
        });
        yield* Deferred.succeed(firstFamilyReply, {
          snapshotSequence: 2,
          threads: [SNAPSHOT.threads[0]!],
        });

        const firstRequest = yield* Queue.take(live.requests);
        expect(familyCalls).toBe(2);
        expect(firstRequest.command).toMatchObject({
          type: "thread.settle",
          threadId: THREAD_ID,
          commandId: firstEntry!.commandId,
        });

        // A second cross-tab entry arriving now must NOT interrupt the retried first send.
        yield* Effect.exit(
          offline.commands.settle.run(offline.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: secondThreadId },
          }),
        );
        const secondEntry = (yield* queued(offline)).find(
          (entry) => entry.threadId === secondThreadId,
        );
        expect(secondEntry).toBeDefined();

        yield* changed;
        yield* Deferred.succeed(firstRequest.reply, { sequence: 4 });
        const secondRequest = yield* Queue.take(live.requests);
        expect(secondRequest.command).toMatchObject({
          type: "thread.settle",
          threadId: secondThreadId,
          commandId: secondEntry!.commandId,
        });
        yield* Deferred.succeed(secondRequest.reply, { sequence: 5 });
        yield* nothingPending(live);
        expect(yield* queued(live)).toEqual([]);
        yield* expectNothingSent(live);
      }),
  );

  it.effect(
    "waits for seenSequence before dispatching a matching action on a lagging live tab",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        const completedThread = {
          ...SNAPSHOT.threads[0]!,
          status: "completed" as const,
          latestRunId: RunId.make("run-1"),
          itemCount: 2,
        };
        const laggingSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [completedThread],
        };
        const queuedAtSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 5,
          threads: [completedThread],
        };
        const pinnedLaterSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 6,
          threads: [{ ...completedThread, pinnedAt: NOW, pinOrderKey: "a" }],
        };

        const live = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
        });
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), laggingSnapshot);
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        const offline = yield* makeHarness({ connected: false, storage });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), queuedAtSnapshot);
        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        expect(yield* queued(offline)).toHaveLength(1);

        yield* changed;
        // Even though thread state at seq 2 matches seq 5, live tab must wait for seq 5 before acting.
        yield* expectNothingSent(live);
        expect(yield* queued(live)).toHaveLength(1);

        // Once live tab catches up to seq 6 where another client pinned the thread, it drops the stale settle.
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), pinnedLaterSnapshot);
        yield* nothingPending(live);
        expect(yield* queued(live)).toEqual([]);
        yield* expectNothingSent(live);
      }),
  );

  it.effect(
    "retries a transiently failed entry when another cross-tab entry requests an in-loop rerun",
    () =>
      Effect.gen(function* () {
        const secondThreadId = ThreadId.make("thread-2");
        const thirdThreadId = ThreadId.make("thread-3");
        const makeThread = (id: ThreadId, title: string) => ({
          ...SNAPSHOT.threads[0]!,
          id,
          title,
          lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
        });
        const secondThread = makeThread(secondThreadId, "Second thread");
        const thirdThread = makeThread(thirdThreadId, "Third thread");
        const fullSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [SNAPSHOT.threads[0]!, secondThread, thirdThread],
        };
        const storage = { value: null as string | null };
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        let familyAttempts = 0;
        const live = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
          family: () => {
            familyAttempts++;
            return familyAttempts === 1
              ? Effect.fail(
                  new OrchestrationV2GetShellSnapshotError({
                    message: "transient family read failure",
                  }),
                )
              : Effect.succeed({ snapshotSequence: 2, threads: [SNAPSHOT.threads[0]!] });
          },
        });
        // THREAD_ID is trimmed to olderSettled on live tab so its first family read fails transiently.
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), {
          ...SNAPSHOT,
          snapshotSequence: 2,
          threads: [secondThread, thirdThread],
          olderSettled: {
            before: "2026-09-12T00:00:00.000Z",
            asOfSequence: 2,
            counts: [{ projectId: ProjectId.make("project"), count: 1 }],
          },
        });
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        const offline = yield* makeHarness({ connected: false, storage });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), fullSnapshot);
        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        yield* Effect.exit(
          offline.commands.settle.run(offline.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: secondThreadId },
          }),
        );

        yield* changed;
        // THREAD_ID failed family read once and was skipped; secondThreadId is now in flight.
        const secondReq = yield* Queue.take(live.requests);
        expect(secondReq.command).toMatchObject({
          type: "thread.settle",
          threadId: secondThreadId,
        });
        expect(familyAttempts).toBe(1);

        // Another tab queues thirdThreadId while secondThreadId is mid-send.
        yield* Effect.exit(
          offline.commands.settle.run(offline.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: thirdThreadId },
          }),
        );
        yield* changed;
        yield* Deferred.succeed(secondReq.reply, { sequence: 3 });

        // The in-loop rerun clears skipped entries so THREAD_ID is retried alongside thirdThreadId.
        const nextReq1 = yield* Queue.take(live.requests);
        expect(nextReq1.command).toMatchObject({ type: "thread.settle", threadId: THREAD_ID });
        yield* Deferred.succeed(nextReq1.reply, { sequence: 4 });
        const nextReq2 = yield* Queue.take(live.requests);
        expect(nextReq2.command).toMatchObject({ type: "thread.settle", threadId: thirdThreadId });
        yield* Deferred.succeed(nextReq2.reply, { sequence: 5 });

        yield* nothingPending(live);
        expect(yield* queued(live)).toEqual([]);
      }),
  );

  it.effect(
    "records rowSequence from merged family rows so a lower-sequence peer waits instead of discarding",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        const olderRow = {
          ...SNAPSHOT.threads[0]!,
          status: "completed" as const,
          latestRunId: RunId.make("run-1"),
          itemCount: 2,
        };
        const newerRow = {
          ...SNAPSHOT.threads[0]!,
          status: "completed" as const,
          latestRunId: RunId.make("run-2"),
          itemCount: 4,
        };
        const offlineMergedSnapshot: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 7,
          threads: [newerRow],
        };
        const peerSnapshotAt7: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 7,
          threads: [olderRow],
        };
        const peerSnapshotAt10: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
          threads: [newerRow],
        };

        const live = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
        });
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), peerSnapshotAt7);
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        const offline = yield* makeHarness({
          connected: false,
          storage,
          rowSequence: (snapshot, threadId) =>
            snapshot === offlineMergedSnapshot && threadId === THREAD_ID ? 10 : undefined,
        });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), offlineMergedSnapshot);
        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        const [entry] = yield* queued(offline);
        expect(entry?.seenSequence).toBe(10);

        yield* changed;
        // Peer at shell sequence 7 must wait for sequence 10 instead of discarding on mismatch.
        yield* expectNothingSent(live);
        expect(yield* queued(live)).toHaveLength(1);

        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), peerSnapshotAt10);
        const request = yield* Queue.take(live.requests);
        expect(request.command).toMatchObject({
          type: "thread.settle",
          threadId: THREAD_ID,
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(request.reply, { sequence: 11 });
        yield* nothingPending(live);
        expect(yield* queued(live)).toEqual([]);
      }),
  );

  it.effect(
    "refreshes a lagging mounted family row via readFamily instead of waiting forever",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        const threadRow = {
          ...SNAPSHOT.threads[0]!,
          status: "completed" as const,
          latestRunId: RunId.make("run-1"),
          itemCount: 2,
        };
        const liveMergedAt10WithMountedSeq7: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
          threads: [threadRow],
        };
        const offlineAt10: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
          threads: [threadRow],
        };
        let familyCalls = 0;
        const live = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
          rowSequence: (snapshot, threadId) =>
            snapshot === liveMergedAt10WithMountedSeq7 && threadId === THREAD_ID ? 7 : undefined,
          family: () => {
            familyCalls++;
            return Effect.succeed({ snapshotSequence: 10, threads: [threadRow] });
          },
        });
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), liveMergedAt10WithMountedSeq7);
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        const offline = yield* makeHarness({ connected: false, storage });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), offlineAt10);
        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        const [entry] = yield* queued(offline);
        expect(entry?.seenSequence).toBe(10);

        yield* changed;
        const request = yield* Queue.take(live.requests);
        expect(familyCalls).toBe(1);
        expect(request.command).toMatchObject({
          type: "thread.settle",
          threadId: THREAD_ID,
          commandId: entry!.commandId,
        });
        yield* Deferred.succeed(request.reply, { sequence: 11 });
        yield* nothingPending(live);
        expect(yield* queued(live)).toEqual([]);
      }),
  );

  it.effect(
    "retries a stale family response when a mounted row has a newer sequence and wakes after a failed family refresh",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        const threadRow = {
          ...SNAPSHOT.threads[0]!,
          status: "completed" as const,
          latestRunId: RunId.make("run-1"),
          itemCount: 2,
        };
        const pinnedRow = { ...threadRow, pinnedAt: NOW, pinOrderKey: "a" };
        const liveMountedSeq7: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 7,
          threads: [threadRow],
        };
        const liveMountedSeq11Pinned: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 7,
          threads: [pinnedRow],
        };
        const liveMountedSeq10Unchanged: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
          threads: [threadRow],
        };
        const offlineAt10: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
          threads: [threadRow],
        };

        // Case 1: failed lagging mounted-family refresh registers a wakeup when the mounted row reaches seenSequence.
        let familyCalls = 0;
        const live1 = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
          rowSequence: (snapshot, threadId) =>
            threadId !== THREAD_ID
              ? undefined
              : snapshot === liveMountedSeq7
                ? 7
                : snapshot === liveMountedSeq10Unchanged
                  ? 10
                  : undefined,
          family: () => {
            familyCalls++;
            return Effect.fail(
              new OrchestrationV2GetShellSnapshotError({ message: "refresh failed" }),
            );
          },
        });
        live1.registry.set(live1.snapshotAtom(ENVIRONMENT_ID), liveMountedSeq7);
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        const offline = yield* makeHarness({ connected: false, storage });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), offlineAt10);
        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        const [entry1] = yield* queued(offline);

        yield* changed;
        expect(familyCalls).toBe(1);
        yield* expectNothingSent(live1);
        expect(yield* queued(live1)).toHaveLength(1);

        // Once the mounted row advances to seq 10, the registered wakeup replays without needing readFamily.
        live1.registry.set(live1.snapshotAtom(ENVIRONMENT_ID), liveMountedSeq10Unchanged);
        const req1 = yield* Queue.take(live1.requests);
        expect(req1.command).toMatchObject({
          type: "thread.settle",
          threadId: THREAD_ID,
          commandId: entry1!.commandId,
        });
        yield* Deferred.succeed(req1.reply, { sequence: 11 });
        yield* nothingPending(live1);
        expect(yield* queued(live1)).toEqual([]);

        // Case 2: a family response older than a newer mounted row is rejected in favor of retrying.
        const familyStarted = yield* Deferred.make<void>();
        const familyReply = yield* Deferred.make<
          OrchestrationV2ThreadFamily,
          OrchestrationV2GetShellSnapshotError
        >();
        const changes2 = yield* Queue.unbounded<void>();
        const pulls2 = yield* Queue.unbounded<void>();
        const live2 = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls2, undefined).pipe(Effect.andThen(Queue.take(changes2))),
          ),
          rowSequence: (snapshot, threadId) =>
            threadId !== THREAD_ID
              ? undefined
              : snapshot === liveMountedSeq7
                ? 7
                : snapshot === liveMountedSeq11Pinned
                  ? 11
                  : undefined,
          family: () =>
            Deferred.succeed(familyStarted, undefined).pipe(
              Effect.andThen(Deferred.await(familyReply)),
            ),
        });
        live2.registry.set(live2.snapshotAtom(ENVIRONMENT_ID), liveMountedSeq7);
        const changed2 = Queue.offer(changes2, undefined).pipe(Effect.andThen(Queue.take(pulls2)));
        yield* Queue.take(pulls2);

        yield* Effect.exit(offline.commands.settle.run(offline.registry, target));
        yield* changed2;
        yield* Deferred.await(familyStarted);
        // While readFamily is in flight, the mounted row advances to seq 11 with a pin while shell stays at seq 7.
        live2.registry.set(live2.snapshotAtom(ENVIRONMENT_ID), liveMountedSeq11Pinned);
        // Stale readFamily returns seq 10 (satisfies seenSequence: 10) without the pin — only the
        // mounted-row freshness check rejects it; retry reads mounted seq 11 and drops the settle.
        yield* Deferred.succeed(familyReply, { snapshotSequence: 10, threads: [threadRow] });
        yield* nothingPending(live2);
        expect(yield* queued(live2)).toEqual([]);
        yield* expectNothingSent(live2);
      }),
  );

  // regression: a reconnect shell that trims older settled threads leaves the snoozed row out

  it.effect(
    "replays mounted-family triages and excludes stale entries from pendingSyncAtom when raw shells differ from merged snapshots",
    () =>
      Effect.gen(function* () {
        const storage = { value: null as string | null };
        const mountedRow = {
          ...SNAPSHOT.threads[0]!,
          pinnedAt: null,
          settledOverride: null,
        };
        const rawShellWithoutMountedRow: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 12,
          threads: [],
        };
        const mergedSeq7: OrchestrationV2ShellSnapshot = {
          ...rawShellWithoutMountedRow,
          threads: [mountedRow],
        };
        const mergedSeq10: OrchestrationV2ShellSnapshot = {
          ...rawShellWithoutMountedRow,
          threads: [mountedRow],
        };
        const mergedPinned: OrchestrationV2ShellSnapshot = {
          ...rawShellWithoutMountedRow,
          threads: [{ ...mountedRow, pinnedAt: NOW }],
        };
        const offlineAt10: OrchestrationV2ShellSnapshot = {
          ...SNAPSHOT,
          snapshotSequence: 10,
          threads: [mountedRow],
        };

        // 1. pendingSyncAtom drops queued entries whose seen state no longer matches sourceSnapshotAtom.
        const offline = yield* makeHarness({ connected: false, storage });
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), offlineAt10);
        yield* Effect.exit(
          offline.commands.settle.run(offline.registry, {
            environmentId: ENVIRONMENT_ID,
            input: { threadId: THREAD_ID },
          }),
        );
        expect(
          offline.registry.get(offline.commands.pendingSyncAtom(ENVIRONMENT_ID)).has(THREAD_ID),
        ).toBe(true);
        offline.registry.set(offline.snapshotAtom(ENVIRONMENT_ID), mergedPinned);
        expect(
          offline.registry.get(offline.commands.pendingSyncAtom(ENVIRONMENT_ID)).has(THREAD_ID),
        ).toBe(false);

        // 2. When raw EnvironmentShells omits the mounted family row and stays static, replay reads
        //    the merged snapshot + rowSequence and wakes when the merged family advances to seq 10.
        const changes = yield* Queue.unbounded<void>();
        const pulls = yield* Queue.unbounded<void>();
        const live = yield* makeHarness({
          storage,
          changes: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(changes))),
          ),
          rowSequence: (snapshot, threadId) =>
            threadId !== THREAD_ID
              ? undefined
              : snapshot === mergedSeq7
                ? 7
                : snapshot === mergedSeq10
                  ? 10
                  : undefined,
          family: () =>
            Effect.fail(new OrchestrationV2GetShellSnapshotError({ message: "refresh failed" })),
        });
        live.registry.set(live.rawShellSnapshotAtom(ENVIRONMENT_ID), rawShellWithoutMountedRow);
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), mergedSeq7);
        const changed = Queue.offer(changes, undefined).pipe(Effect.andThen(Queue.take(pulls)));
        yield* Queue.take(pulls);

        // Trigger replay with the queued entry still stored; raw shell has seq 12 and no row,
        // while merged snapshot has the mounted row at rowSequence 7 (< seenSequence 10).
        yield* changed;
        yield* expectNothingSent(live);
        expect(yield* queued(live)).toHaveLength(1);

        // Advance only the merged family snapshot (raw EnvironmentShells does not change).
        live.registry.set(live.snapshotAtom(ENVIRONMENT_ID), mergedSeq10);
        const req = yield* Queue.take(live.requests);
        expect(req.command).toMatchObject({ type: "thread.settle", threadId: THREAD_ID });
        yield* Deferred.succeed(req.reply, { sequence: 13 });
        yield* nothingPending(live);
        expect(yield* queued(live)).toEqual([]);
      }),
  );
});
