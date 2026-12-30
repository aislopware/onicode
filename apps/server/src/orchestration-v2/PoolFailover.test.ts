import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@onicode/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@onicode/contracts/orchestrationV2";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";
import type { ServerProvider } from "@onicode/contracts/server";
import { checkpointWorkspace } from "@onicode/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Pools from "../../testkit/AccountPools.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";

/**
 * Account failover end to end: the real orchestrator, recovery sweep, pool router and health
 * tracker over scripted providers.
 */
const model = "claude-opus-5-5";
const threadId = ThreadId.make("thread:pool-failover");
const auto: ThreadAccountRouting = { mode: "auto", poolId: Pools.claudePoolId };
const pinned: ThreadAccountRouting = { mode: "pinned", poolId: Pools.claudePoolId };
const { claudeAu, claudeTeam, claudeReserve } = Pools.accounts;

type DispatchCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

const killed: OrchestrationV2ProviderFailure = {
  class: "transport_error",
  code: "process_killed_by_signal",
  message: "Claude Code process terminated by signal SIGTERM.",
  retryable: true,
};
const signedOut: OrchestrationV2ProviderFailure = {
  class: "permission_error",
  code: "authentication_failed",
  message: "OAuth token has expired.",
  retryable: false,
};
const outOfQuota = (resetsIn: Duration.Input) =>
  Effect.map(DateTime.now, (now): OrchestrationV2ProviderFailure => ({
    class: "usage_limit",
    code: "api_error_429",
    message: "You've hit your session limit.",
    retryable: true,
    limitKind: "quota",
    resetAt: DateTime.formatIso(DateTime.addDuration(now, resetsIn)),
  }));

const setup = Effect.fn("test.poolFailover.setup")(function* (options?: {
  readonly accountRouting?: ThreadAccountRouting;
  readonly autoResume?: boolean;
  /** The thread is a task of a linked environment. */
  readonly linkedTask?: boolean;
}) {
  yield* TestClock.setTime(Date.parse("2026-12-22T07:00:00.000Z"));
  const cwd = yield* checkpointWorkspace("pool-failover");
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  const sweeps = new Map<string, Effect.Effect<void>>();
  // The registry mock reads this array on each call.
  const providers: Array<ServerProvider> = Object.values(Pools.accounts);
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "oni-pool-failover-",
    name: "pool-failover",
    settings: { ...Pools.settings, autoResumeLimitedThreads: options?.autoResume ?? true },
    providerRegistry: ProviderRegistryMock.layer(providers),
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
      [claudeAu, claudeTeam, claudeReserve].map(({ instanceId, driver }: ServerProvider) =>
        McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          compacts: true,
        }),
      ),
    ),
  });
  const services = yield* Layer.build(
    UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.succeed(Scheduler.Scheduler, {
          kick: () => Effect.void,
          register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
      ),
      Layer.provideMerge(base),
      Layer.provideMerge(Pools.makeLayerRouter(providers)),
    ),
  );
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settled = Effect.gen(function* () {
      for (let pass = 0; pass < 3; pass += 1) {
        yield* worker.drain();
        yield* Effect.yieldNow;
      }
    });
    /** Runs `action` and waits until it committed an event that matches. */
    const until = Effect.fnUntraced(function* <E, R>(
      action: Effect.Effect<unknown, E, R>,
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) {
      const afterSequence = yield* eventSink.latestSequence();
      const seen = yield* orchestrator
        .streamDomainEventsFrom(afterSequence)
        .pipe(Stream.filter(predicate), Stream.take(1), Stream.runDrain, Effect.forkScoped);
      yield* action;
      yield* worker.drain();
      yield* Fiber.join(seen);
      yield* settled;
    });
    const isRunning = (event: OrchestrationV2DomainEvent) =>
      event.type === "provider-turn.updated" && event.payload.status === "running";
    let sent = 0;
    const send = (text: string, overrides: Partial<DispatchCommand> = {}) => {
      sent += 1;
      return orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${sent}`),
        threadId,
        messageId: MessageId.make(`message:${sent}`),
        text,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        ...overrides,
      });
    };
    const end = Effect.fnUntraced(function* (
      outcome: "completed" | OrchestrationV2ProviderFailure,
      started = turns.at(-1)!,
    ) {
      const { turn, events } = started;
      const now = yield* DateTime.now;
      const projection = yield* orchestrator.getThreadProjection(turn.threadId);
      const providerTurn = projection.providerTurns.find(
        (entry) => entry.runAttemptId === turn.attemptId,
      )!;
      const driver = claudeAu.driver;
      const status = outcome === "completed" ? "completed" : "failed";
      yield* until(
        Queue.offerAll(events, [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...providerTurn, status, completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: turn.runOrdinal,
            failureItemOrdinal: 1,
            ...(outcome === "completed"
              ? { status: "completed" as const }
              : { status: "failed" as const, failure: outcome }),
            threadDisposition: "reusable",
          },
        ]),
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === status,
      );
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:pool-failover"),
      title: "Failover",
      modelSelection: { instanceId: claudeAu.instanceId, model },
      accountRouting: options?.accountRouting ?? auto,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      ...(options?.linkedTask === true
        ? {
            linkOrigin: {
              sessionId: "session:laptop",
              label: "Laptop",
            },
            delegatedFrom: {
              environmentId: EnvironmentId.make("environment:laptop"),
              threadId: ThreadId.make("thread:laptop"),
              title: "Laptop",
            },
          }
        : {}),
      createdBy: "user",
      creationSource: "web",
    });
    return {
      orchestrator,
      turns,
      send,
      end,
      until,
      say: (text: string, started = turns.at(-1)!) =>
        Effect.gen(function* () {
          const { turn, events } = started;
          const now = yield* DateTime.now;
          const { providerTurns } = yield* orchestrator.getThreadProjection(turn.threadId);
          const itemId = TurnItemId.make(`item:${turn.attemptId}`);
          yield* until(
            Queue.offer(events, {
              type: "turn_item.updated",
              driver: claudeAu.driver,
              turnItem: {
                id: itemId,
                type: "assistant_message",
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThread.id,
                providerTurnId: providerTurns.find(
                  (entry) => entry.runAttemptId === turn.attemptId,
                )!.id,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: turn.runOrdinal * 100 + 1,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                messageId: MessageId.make(`answer:${turn.attemptId}`),
                text,
                streaming: false,
              },
            }),
            (event) => event.type === "turn-item.updated" && event.payload.id === itemId,
          );
        }),
      start: (text: string, overrides?: Partial<DispatchCommand>) =>
        until(send(text, overrides), isRunning),
      /** The thread's running turn hands a task to a subagent on its own account. */
      delegate: Effect.gen(function* () {
        const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* until(
          orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId: threadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection: { instanceId: claudeAu.instanceId, model },
            accountRouting: auto,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          }),
          isRunning,
        );
      }),
      /** The user deletes the account. */
      deleteAccount: ({ instanceId }: ServerProvider) => {
        providers.splice(
          providers.findIndex((provider) => provider.instanceId === instanceId),
          1,
        );
      },
      addAccount: (account: ServerProvider) => providers.unshift(account),
      /** The account's usage page shows its week as spent. */
      spendWeek: Effect.fnUntraced(function* (
        { instanceId }: ServerProvider,
        resetsIn: Duration.Input,
      ) {
        const now = yield* DateTime.now;
        const index = providers.findIndex((provider) => provider.instanceId === instanceId);
        providers[index] = {
          ...providers[index]!,
          usageLimits: {
            checkedAt: DateTime.formatIso(now),
            windows: [
              {
                id: "weekly",
                label: "Weekly",
                kind: "weekly",
                usedPercent: 100,
                resetsAt: DateTime.formatIso(DateTime.addDuration(now, resetsIn)),
              },
            ],
          },
        };
      }),
      /** Whether the sweep would still look at the thread by then. */
      isListedIn: Effect.fnUntraced(function* (later: { readonly days: number }) {
        const now = DateTime.add(yield* DateTime.now, later);
        return (yield* projections.getFailoverCandidates({ now })).length === 1;
      }),
      /** One tick of the recovery sweep, `after` a while. */
      sweep: (after: Duration.Input = 0) =>
        TestClock.adjust(after).pipe(
          Effect.andThen(Effect.suspend(() => sweeps.get("usage-limit-recovery")!)),
          Effect.andThen(settled),
        ),
      settled,
      /** The accounts the thread's started turns ran on. */
      ranOn: () => turns.map(({ turn }) => turn.modelSelection.instanceId),
      projection: orchestrator.getThreadProjection(threadId),
      /** Whether clients read the thread's failed run as one the server continues. */
      recovery: orchestrator
        .getThreadShell(threadId)
        .pipe(Effect.map((shell) => shell?.runRecovery)),
      /** How often a sweep told clients what became of a run. */
      settlements: Effect.gen(function* () {
        const seen: Array<string | null> = [];
        let last: OrchestrationV2DomainEvent["payload"] | undefined;
        yield* eventSink
          .stream({
            threadId,
            throughSequence: yield* eventSink.latestSequence(),
            eventType: "thread.metadata-updated",
          })
          .pipe(
            Stream.runForEach(({ event }) =>
              Effect.sync(() => {
                if (event.type !== "thread.metadata-updated") return;
                const { runRecovery, ...rest } = event.payload;
                const before = last;
                last = event.payload;
                if (runRecovery == null) return;
                // Another change to the thread repeats the field; a sweep writes only the field.
                if (before !== undefined && "runRecovery" in before) {
                  const { runRecovery: earlier, ...others } = before;
                  const repeated = JSON.stringify(earlier) === JSON.stringify(runRecovery);
                  if (repeated && JSON.stringify(others) !== JSON.stringify(rest)) return;
                }
                seen.push(runRecovery.waitingUntil);
              }),
            ),
          );
        return seen;
      }),
    };
  }).pipe(Effect.provide(services));
});

const summaries = (projection: Pick<OrchestrationV2ThreadProjection, "messages">) =>
  projection.messages.flatMap((message) => message.notification?.summary ?? []);

it.effect("a killed agent process is retried on its own account", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(killed);
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu"]);

    yield* thread.sweep("5 seconds");
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu"]);
    // The agent never answered, so it gets the request itself.
    expect(thread.turns[1]!.turn.message.text).toBe("Fix the tests");
    expect(summaries(yield* thread.projection)).toEqual([
      "Retried after the agent process stopped",
    ]);

    yield* thread.end("completed");
    yield* thread.sweep("1 hour");
    expect(thread.ranOn()).toHaveLength(2);
  }),
);

it.effect("an account whose agent keeps dying hands over once, then the thread stops", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(killed);
    yield* thread.sweep("5 seconds");
    yield* thread.end(killed);
    yield* thread.sweep("59 seconds");
    expect(thread.ranOn()).toHaveLength(2);
    yield* thread.sweep("1 second");
    yield* thread.end(killed);
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu", "claudeAu", "claudeTeam"]);

    yield* thread.end(killed);
    yield* thread.sweep("5 minutes");
    yield* thread.sweep("1 hour");
    expect(thread.ranOn()).toHaveLength(4);
  }),
);

it.effect("a spent account moves an Auto thread once and stays Auto", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam"]);
    const projection = yield* thread.projection;
    expect(projection.thread.accountRouting).toEqual(auto);
    expect(projection.runs.at(-1)?.automaticContinuation).toEqual({
      cause: "quota",
      fromInstanceId: "claudeAu",
    });
    expect(summaries(projection)).toEqual([
      "Moved from claudeAu to claudeTeam: usage limit reached",
    ]);

    // A message from a client that still shows the old account follows the thread.
    yield* thread.end("completed");
    yield* thread.start("And the docs", {
      modelSelection: { instanceId: claudeAu.instanceId, model },
    });
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam", "claudeTeam"]);
    expect((yield* thread.projection).thread.accountRouting).toEqual(auto);
  }),
);

it.effect("a queued message waits for the failed turn to continue, then follows its account", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
    yield* thread.end(yield* outOfQuota("3 hours"));
    expect(thread.ranOn()).toEqual(["claudeAu"]);

    yield* thread.sweep();
    expect(thread.turns).toHaveLength(2);
    expect(thread.turns[1]!.turn.message.text).toMatch(/User message:\nFix the tests$/);
    yield* thread.end("completed");
    expect(thread.turns.at(-1)!.turn.message.text).toBe("Then the docs");
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam", "claudeTeam"]);
  }),
);

it.effect("a message behind a failed compaction runs as soon as an account can take it", () =>
  Effect.gen(function* () {
    const { resetAt: _resetAt, ...noReset } = yield* outOfQuota(0);
    const rateLimited: OrchestrationV2ProviderFailure = { ...noReset, limitKind: "throttle" };
    const hours3 = outOfQuota("3 hours");
    for (const { accountRouting, failure, waits, ranOn } of [
      { accountRouting: auto, failure: hours3, waits: null, ranOn: "claudeTeam" },
      {
        accountRouting: auto,
        failure: Effect.succeed(signedOut),
        waits: null,
        ranOn: "claudeTeam",
      },
      { accountRouting: auto, failure: Effect.succeed(killed), waits: null, ranOn: "claudeAu" },
      {
        accountRouting: pinned,
        failure: Effect.succeed(rateLimited),
        waits: null,
        ranOn: "claudeAu",
      },
      { accountRouting: pinned, failure: hours3, waits: "3 hours", ranOn: "claudeAu" },
      {
        accountRouting: pinned,
        failure: Effect.succeed(noReset),
        waits: "15 minutes",
        ranOn: "claudeAu",
      },
    ] as const) {
      const thread = yield* setup({ accountRouting });
      yield* thread.start("Fix the tests");
      yield* thread.end("completed");
      yield* thread.start("/compact");
      yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
      yield* thread.end(yield* failure);
      yield* thread.sweep();
      if (waits !== null) {
        expect(thread.turns).toHaveLength(2);
        yield* thread.sweep(waits);
      }
      expect(thread.turns).toHaveLength(3);
      expect(thread.turns.at(-1)!.turn.message.text).toMatch(/Then the docs$/);
      expect(thread.ranOn().at(-1)).toBe(ranOn);
    }
  }),
);

it.effect("a message behind a compaction takes whichever account resets first", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end("completed");
    yield* thread.spendWeek(claudeTeam, "30 minutes");
    yield* thread.spendWeek(claudeReserve, "2 days");
    yield* thread.start("/compact");
    yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep("29 minutes");
    expect(thread.turns).toHaveLength(2);
    yield* thread.sweep("2 minutes");
    expect(thread.ranOn().at(-1)).toBe("claudeTeam");
  }),
);

it.effect(
  "a message behind a compaction takes an account that opens soon without auto-resume",
  () =>
    Effect.gen(function* () {
      const thread = yield* setup({ autoResume: false });
      yield* thread.start("Fix the tests");
      yield* thread.end("completed");
      yield* thread.spendWeek(claudeTeam, "5 minutes");
      yield* thread.spendWeek(claudeReserve, "2 days");
      yield* thread.start("/compact");
      yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
      yield* thread.end(yield* outOfQuota("3 hours"));
      yield* thread.sweep();
      expect(thread.turns).toHaveLength(2);
      yield* thread.sweep("6 minutes");
      expect(thread.ranOn().at(-1)).toBe("claudeTeam");
    }),
);

it.effect("a refused compaction with nothing behind it starts no turn at the reset", () =>
  Effect.gen(function* () {
    for (const accountRouting of [auto, pinned]) {
      const thread = yield* setup({ accountRouting });
      yield* thread.start("Fix the tests");
      yield* thread.end("completed");
      yield* thread.start("/compact");
      yield* thread.end(yield* outOfQuota("3 hours"));
      yield* thread.sweep();
      expect((yield* thread.projection).thread.limitRecovery ?? null).toBeNull();
      yield* thread.sweep("3 hours");
      yield* thread.sweep("1 minute");
      expect(thread.turns).toHaveLength(2);
    }
  }),
);

it.effect(
  "a message behind a compaction that died runs even while the account reads as spent",
  () =>
    Effect.gen(function* () {
      const thread = yield* setup({ accountRouting: pinned });
      yield* thread.start("Fix the tests");
      yield* thread.end("completed");
      yield* thread.start("/compact");
      yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
      yield* thread.spendWeek(claudeAu, "3 hours");
      yield* thread.end(killed);
      expect(thread.turns).toHaveLength(3);
      expect(thread.turns.at(-1)!.turn.message.text).toMatch(/Then the docs$/);
    }),
);

it.effect("a message behind a compaction follows the thread to another account", () =>
  Effect.gen(function* () {
    const thread = yield* setup({ accountRouting: pinned });
    yield* thread.start("Fix the tests");
    yield* thread.end("completed");
    yield* thread.start("/compact");
    yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    expect(thread.turns).toHaveLength(2);
    yield* thread.orchestrator.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("change-account"),
      threadId,
      modelSelection: { instanceId: claudeTeam.instanceId, model },
    });
    yield* thread.sweep("10 minutes");
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu", "claudeTeam"]);
  }),
);

it.effect("the user can start a message that waits behind a refused compaction", () =>
  Effect.gen(function* () {
    const thread = yield* setup({ accountRouting: pinned });
    yield* thread.start("Fix the tests");
    yield* thread.end("completed");
    yield* thread.start("/compact");
    yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    expect(thread.turns).toHaveLength(2);
    const queued = (yield* thread.projection).runs.find((run) => run.status === "queued")!;
    yield* thread.orchestrator.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("start-queued"),
      threadId,
      runId: queued.id,
    });
    yield* thread.settled;
    expect(thread.turns).toHaveLength(3);
    expect(thread.turns.at(-1)!.turn.message.text).toMatch(/Then the docs$/);
  }),
);

it.effect("a refused compaction in a finished task is not resumed at the reset", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Delegate a review");
    yield* thread.delegate;
    const child = thread.turns.at(-1)!;
    yield* thread.end("completed", child);
    yield* thread.start("/compact", { threadId: child.turn.threadId });
    const turns = thread.turns.length;
    yield* thread.end(yield* outOfQuota("3 hours"));
    for (const after of [0, "11 minutes", "3 hours", "1 minute"] as const) {
      yield* thread.sweep(after);
    }
    expect(thread.turns).toHaveLength(turns);
  }),
);

it.effect("a signed-out account moves the thread and is not used again", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(signedOut);
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam"]);
    expect(summaries(yield* thread.projection)).toEqual([
      "Moved from claudeAu to claudeTeam: sign-in needed",
    ]);
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam", "claudeAgent"]);
  }),
);

it.effect("a thread with every account spent continues at the first reset", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    yield* thread.end(yield* outOfQuota("1 hour"));
    yield* thread.sweep();
    yield* thread.end(yield* outOfQuota("2 hours"));
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam", "claudeAgent"]);

    yield* thread.sweep("59 minutes");
    expect(thread.ranOn()).toHaveLength(3);
    // The account that already refused this thread is the first one back.
    yield* thread.sweep("2 minutes");
    expect(thread.ranOn().slice(3)).toEqual(["claudeTeam"]);
  }),
);

it.effect("a pinned thread never changes account", () =>
  Effect.gen(function* () {
    const thread = yield* setup({ accountRouting: pinned });
    yield* thread.start("Fix the tests");
    yield* thread.end(yield* outOfQuota("1 hour"));
    yield* thread.sweep();
    yield* thread.sweep("30 minutes");
    expect(thread.ranOn()).toEqual(["claudeAu"]);
    yield* thread.sweep("31 minutes");
    expect(new Set(thread.ranOn())).toEqual(new Set(["claudeAu"]));
    expect((yield* thread.projection).thread.accountRouting).toEqual(pinned);
  }),
);

it.effect("nothing continues a thread whose automatic resume the user cancelled", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    const failure = yield* outOfQuota("1 hour");
    yield* thread.end(failure);
    const runId = (yield* thread.projection).runs[0]!.id;
    yield* thread.orchestrator.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make("cancel-resume"),
      threadId,
      limitRecovery: { runId, resetAt: failure.resetAt!, autoResume: false },
    });
    yield* thread.sweep();
    yield* thread.sweep("2 hours");
    expect(thread.ranOn()).toEqual(["claudeAu"]);
  }),
);

it.effect("an agent that names another account pins the thread to it", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests", {
      modelSelection: { instanceId: claudeReserve.instanceId, model },
      createdBy: "agent",
      creationSource: "mcp",
    });
    expect(thread.ranOn()).toEqual(["claudeAgent"]);
    expect((yield* thread.projection).thread.accountRouting).toEqual(pinned);
  }),
);

it.effect("a turn cut off midway continues: in place, or with its work on another account", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.say("I fixed the parser. Next is the lexer.");
    yield* thread.end(killed);
    yield* thread.sweep("5 seconds");
    expect(thread.turns[1]!.turn.message.text).toMatch(/^Continue where you left off\./);

    yield* thread.say("The lexer is half done.");
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    const { text } = thread.turns[2]!.turn.message;
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu", "claudeTeam"]);
    expect(text).toContain("Fix the tests");
    expect(text).toContain("The lexer is half done.");
  }),
);

it.effect("a thread returns to its account after the reset, once", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("One");
    yield* thread.end(yield* outOfQuota("1 hour"));
    yield* thread.sweep();
    yield* thread.end(yield* outOfQuota("5 hours"));
    yield* thread.sweep();
    yield* thread.end("completed");
    // On the reserve account now, while a balanced one is back.
    yield* thread.sweep("2 hours");
    yield* thread.start("Two");
    yield* thread.end("completed");
    yield* thread.start("Three");
    yield* thread.end("completed");
    expect(thread.ranOn()).toEqual([
      "claudeAu",
      "claudeTeam",
      "claudeAgent",
      "claudeAu",
      "claudeAu",
    ]);
  }),
);

it.effect("a stopped thread stays stopped", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(killed);
    yield* thread.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId,
    });
    yield* thread.sweep("5 seconds");
    yield* thread.sweep("1 minute");
    expect(thread.ranOn()).toEqual(["claudeAu"]);
  }),
);

it.effect("a snoozed thread continues when its snooze ends", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("snooze"),
      threadId,
      snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 5 })),
    });
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu"]);
    yield* thread.sweep("5 minutes");
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam"]);
  }),
);

it.effect("a long snooze promises only a resume that will come", () =>
  Effect.gen(function* () {
    for (const { autoResume, prompt } of [
      { autoResume: true, prompt: "Fix the docs" },
      { autoResume: false, prompt: "Fix the docs" },
      { autoResume: true, prompt: "/compact" },
    ]) {
      const thread = yield* setup({ accountRouting: pinned, autoResume });
      yield* thread.start("Fix the tests");
      yield* thread.end("completed");
      yield* thread.start(prompt);
      yield* thread.orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze"),
        threadId,
        snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 15 })),
      });
      yield* thread.end(yield* outOfQuota("3 hours"));
      yield* thread.sweep();
      const resumes = autoResume && prompt !== "/compact";
      expect((yield* thread.recovery)?.state).toBe(resumes ? "waiting" : undefined);
    }
  }),
);

it.effect("a short snooze delays the retry of a rate limit and does not cancel it", () =>
  Effect.gen(function* () {
    const { resetAt: _resetAt, ...noReset } = yield* outOfQuota(0);
    const thread = yield* setup({ autoResume: false });
    yield* thread.start("Fix the tests");
    yield* thread.end({ ...noReset, limitKind: "throttle" });
    yield* thread.orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("snooze"),
      threadId,
      snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 5 })),
    });
    yield* thread.sweep("2 minutes");
    expect(thread.turns).toHaveLength(1);
    yield* thread.sweep("3 minutes");
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu"]);
  }),
);

it.effect("a delegated task changes account without reporting a failure to its parent", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Delegate a review");
    yield* thread.delegate;
    const task = Effect.map(thread.projection, ({ subagents }) => subagents[0]!);
    yield* thread.end(yield* outOfQuota("3 hours"));
    expect((yield* task).status).toBe("running");
    yield* thread.sweep();
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu", "claudeTeam"]);
    expect((yield* task).status).toBe("running");
    yield* thread.end("completed");
    expect((yield* task).status).toBe("completed");

    // A finished task's thread that is used again recovers like any other.
    const { childThreadId } = yield* task;
    yield* thread.start("One more thing", { threadId: childThreadId! });
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    expect(thread.ranOn().slice(3)).toEqual(["claudeTeam", "claudeAgent"]);
  }),
);

it.effect("a queued message follows its thread off an account that is deleted meanwhile", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.send("Then the docs", { dispatchMode: { type: "queue_after_active" } });
    yield* thread.end(yield* outOfQuota("3 hours"));
    yield* thread.sweep();
    thread.deleteAccount(claudeAu);
    yield* thread.end("completed");
    expect(thread.turns.at(-1)!.turn.message.text).toBe("Then the docs");
    expect(thread.ranOn()).toEqual(["claudeAu", "claudeTeam", "claudeTeam"]);
  }),
);

it.effect("a linked environment's task is not settled while its failed run continues", () =>
  Effect.gen(function* () {
    const thread = yield* setup({ linkedTask: true });
    yield* thread.start("Run the suite");
    yield* thread.end(killed);
    const settle = (id: string) =>
      Effect.gen(function* () {
        return yield* thread.orchestrator.dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make(id),
          threadId,
          snapshotAt: (yield* thread.projection).thread.updatedAt,
        });
      }).pipe(Effect.exit);
    expect(Exit.isFailure(yield* settle("settle-early"))).toBe(true);
    yield* thread.sweep("5 seconds");
    expect(thread.ranOn()).toHaveLength(2);
    yield* thread.end("completed");
    expect(Exit.isSuccess(yield* settle("settle-done"))).toBe(true);
  }),
);

it.effect("a rate limit that names a retry time is retried once a minute, with the request", () =>
  Effect.gen(function* () {
    const thread = yield* setup({ accountRouting: pinned });
    const rateLimited = Effect.map(outOfQuota("5 seconds"), (failure) => ({
      ...failure,
      limitKind: "throttle" as const,
    }));
    yield* thread.start("Fix the tests");
    yield* thread.end(yield* rateLimited);
    yield* thread.sweep();
    yield* thread.sweep("6 seconds");
    yield* thread.sweep("30 seconds");
    expect(thread.ranOn()).toHaveLength(1);
    expect((yield* thread.projection).thread.limitRecovery ?? null).toBeNull();
    yield* thread.sweep("24 seconds");
    expect(thread.turns).toHaveLength(2);
    expect(thread.turns[1]!.turn.message.text).toBe("Fix the tests");
  }),
);

it.effect("a pinned thread whose rate limit closed its account continues once it opens", () =>
  Effect.gen(function* () {
    for (const retryAfter of [null, "2 minutes", "20 minutes"] as const) {
      const thread = yield* setup({ accountRouting: pinned });
      const rateLimited = Effect.map(outOfQuota(retryAfter ?? 0), (failure) => {
        const { resetAt, ...rest } = failure;
        return {
          ...rest,
          limitKind: "throttle" as const,
          ...(retryAfter === null ? {} : { resetAt }),
        };
      });
      yield* thread.start("Fix the tests");
      yield* thread.end(yield* rateLimited);
      yield* thread.sweep("1 minute");
      yield* thread.end(yield* rateLimited);
      yield* thread.sweep();
      expect((yield* thread.recovery)?.state).toBe("waiting");
      yield* thread.sweep("14 minutes");
      expect(thread.ranOn()).toHaveLength(2);
      yield* thread.sweep("6 minutes");
      expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu", "claudeAu"]);
    }
  }),
);

it.effect("a wait outlives a restart that has not loaded the account yet", () =>
  Effect.gen(function* () {
    const { resetAt: _resetAt, ...noReset } = yield* outOfQuota(0);
    const rateLimited: OrchestrationV2ProviderFailure = { ...noReset, limitKind: "throttle" };
    const thread = yield* setup({ accountRouting: pinned });
    yield* thread.start("Fix the tests");
    yield* thread.end(rateLimited);
    yield* thread.sweep("1 minute");
    yield* thread.end(rateLimited);
    yield* thread.sweep();
    thread.deleteAccount(claudeAu);
    yield* thread.sweep("16 minutes");
    expect(thread.turns).toHaveLength(2);
    thread.addAccount(claudeAu);
    // The mock registry announces no change, so only the longest pause between sweeps ends the wait.
    yield* thread.sweep("10 minutes");
    expect(thread.turns).toHaveLength(3);
  }),
);

it.effect("a rate limit on an account that is closed already waits until it opens", () =>
  Effect.gen(function* () {
    const { resetAt: _resetAt, ...noReset } = yield* outOfQuota(0);
    const rateLimited: OrchestrationV2ProviderFailure = { ...noReset, limitKind: "throttle" };
    const thread = yield* setup({ accountRouting: pinned });
    yield* thread.start("Fix the tests");
    yield* thread.end(rateLimited);
    yield* thread.sweep("1 minute");
    yield* thread.end(rateLimited);
    yield* thread.sweep("12 minutes");
    yield* thread.start("Try again");
    yield* thread.end(rateLimited);
    // After a restart the account may not be loaded yet.
    thread.deleteAccount(claudeAu);
    yield* thread.sweep("1 minute");
    expect(thread.turns).toHaveLength(3);
    thread.addAccount(claudeAu);
    yield* thread.sweep("2 minutes");
    expect(thread.turns).toHaveLength(4);
    expect(thread.turns[3]!.turn.message.text).toBe("Try again");
  }),
);

it.effect("an error the agent prints as its reply is no answer and no progress", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    for (const after of ["5 seconds", "1 minute"] as const) {
      yield* thread.say("\n⚠ UNAVAILABLE (code 503): The service is overloaded.\n");
      yield* thread.end({ ...killed, class: "provider_error", code: "UNAVAILABLE" });
      yield* thread.sweep(after);
      expect(thread.turns.at(-1)!.turn.message.text).toBe("Fix the tests");
    }
    yield* thread.say("\n⚠ UNAVAILABLE (code 503): The service is overloaded.\n");
    yield* thread.end({ ...killed, class: "provider_error", code: "UNAVAILABLE" });
    yield* thread.sweep("10 minutes");
    expect(thread.ranOn()).toHaveLength(3);
  }),
);

it.effect("a parent hears about a task whose thread was put away before its retry", () =>
  Effect.gen(function* () {
    for (const putAway of ["thread.archive", "thread.settle"] as const) {
      const thread = yield* setup();
      yield* thread.start("Delegate a review");
      yield* thread.delegate;
      const task = Effect.map(thread.projection, ({ subagents }) => subagents[0]!);
      yield* thread.end(killed);
      expect((yield* task).status).toBe("running");
      yield* thread.orchestrator.dispatch({
        type: putAway,
        commandId: CommandId.make("put-away"),
        threadId: (yield* task).childThreadId!,
      });
      yield* thread.sweep("5 seconds");
      expect((yield* task).status).toBe("failed");
      expect(thread.ranOn()).toEqual(["claudeAu", "claudeAu"]);
    }
  }),
);

it.effect("a run that waits days for a reset nobody reported is kept until a day after it", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    for (const reset of ["3 days", "4 days"] as const) {
      yield* thread.end(yield* outOfQuota(reset));
      yield* thread.sweep();
    }
    const { resetAt: _, ...unnamed } = yield* outOfQuota("1 hour");
    yield* thread.spendWeek(claudeReserve, "5 days");
    yield* thread.end(unnamed);
    yield* thread.sweep();
    expect((yield* thread.recovery)?.state).toBe("waiting");
    expect(yield* Effect.forEach([2, 3, 5], (days) => thread.isListedIn({ days }))).toEqual([
      true,
      true,
      false,
    ]);
  }),
);

it.effect("a thread that ran many turns since its move still returns to its account", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("One");
    yield* thread.end(yield* outOfQuota("1 hour"));
    yield* thread.sweep();
    yield* thread.end(yield* outOfQuota("1 hour"));
    yield* thread.sweep();
    for (let turn = 0; turn < 4; turn += 1) {
      yield* thread.end("completed");
      yield* TestClock.adjust("20 minutes");
      yield* thread.start(`Turn ${turn}`);
    }
    expect(thread.ranOn()).toEqual([
      "claudeAu",
      "claudeTeam",
      "claudeAgent",
      "claudeAgent",
      "claudeAgent",
      "claudeAu",
      "claudeAu",
    ]);
  }),
);

it.effect("no resume is announced when automatic resume is off", () =>
  Effect.gen(function* () {
    const thread = yield* setup({ autoResume: false });
    yield* thread.start("Fix the tests");
    for (const reset of ["3 hours", "4 hours", "5 hours"] as const) {
      yield* thread.end(yield* outOfQuota(reset));
      yield* thread.sweep();
    }
    expect(yield* thread.recovery).toBeUndefined();
    yield* thread.sweep("4 hours");
    expect(thread.ranOn()).toHaveLength(3);
  }),
);

const continuations = Metric.snapshot.pipe(
  Effect.map(
    (snapshots) =>
      new Map(
        snapshots.flatMap((entry) =>
          entry.id === "oni_pool_continuations_total" && entry.type === "Counter"
            ? [
                [
                  `${entry.attributes?.driver} ${entry.attributes?.signal} ${entry.attributes?.outcome}`,
                  Number(entry.state.count),
                ] as const,
              ]
            : [],
        ),
      ),
  ),
);
/** What `run` added to the continuation counter. */
const counted = Effect.fnUntraced(function* <E, R>(run: Effect.Effect<unknown, E, R>) {
  const before = yield* continuations;
  yield* run;
  const after = yield* continuations;
  return Object.fromEntries(
    [...after]
      .map(([key, count]) => [key, count - (before.get(key) ?? 0)] as const)
      .filter(([, count]) => count > 0),
  );
});

it.effect("clients read a failed run as recovering until its retry starts or is given up", () =>
  Effect.gen(function* () {
    const thread = yield* setup({ accountRouting: pinned });
    yield* thread.start("Fix the tests");
    expect(yield* thread.recovery).toBeUndefined();
    yield* thread.end(killed);
    expect(yield* thread.recovery).toEqual({
      state: "pending",
      until: "2026-12-22T07:10:00.000Z",
    });
    yield* thread.sweep();
    expect((yield* thread.recovery)?.state).toBe("pending");
    yield* thread.sweep("5 seconds");
    expect(yield* thread.recovery).toBeUndefined();

    yield* thread.end(killed);
    yield* thread.sweep("1 minute");
    yield* thread.end(killed);
    expect((yield* thread.recovery)?.state).toBe("pending");
    expect(yield* thread.settlements).toEqual([]);
    const outcomes = yield* counted(thread.sweep().pipe(Effect.andThen(thread.sweep())));
    expect(yield* thread.recovery).toBeUndefined();
    expect(yield* thread.settlements).toEqual([null]);
    expect(outcomes).toEqual({ "claudeAgent crash stopped:retries-spent": 1 });
  }),
);

it.effect("clients learn once when a thread with every account spent resumes", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    const outcomes = yield* counted(
      Effect.gen(function* () {
        for (const reset of ["3 days", "1 day", "2 days"] as const) {
          yield* thread.end(yield* outOfQuota(reset));
          expect((yield* thread.recovery)?.state).toBe("pending");
          yield* thread.sweep();
        }
        yield* thread.sweep("20 minutes");
        yield* thread.sweep("20 minutes");
      }),
    );
    expect(yield* thread.recovery).toEqual({
      state: "waiting",
      until: "2026-12-23T07:00:00.000Z",
    });
    expect(yield* thread.settlements).toEqual(["2026-12-23T07:00:00.000Z"]);
    expect(outcomes).toEqual({ "claudeAgent quota moved": 2, "claudeAgent quota waiting": 1 });
    yield* thread.sweep("1 day");
    expect(yield* thread.recovery).toBeUndefined();
    expect(thread.ranOn()).toHaveLength(4);
  }),
);

it.effect("clients learn when a pinned thread resumes, and that one without resume does not", () =>
  Effect.gen(function* () {
    const resuming = yield* setup({ accountRouting: pinned });
    yield* resuming.start("Fix the tests");
    yield* resuming.end(yield* outOfQuota("5 hours"));
    yield* resuming.sweep();
    expect(yield* resuming.recovery).toEqual({
      state: "waiting",
      until: "2026-12-22T12:00:00.000Z",
    });

    const stopped = yield* setup({ accountRouting: pinned, autoResume: false });
    yield* stopped.start("Fix the tests");
    yield* stopped.end(yield* outOfQuota("5 hours"));
    expect((yield* stopped.recovery)?.state).toBe("pending");
    yield* stopped.sweep();
    expect(yield* stopped.recovery).toBeUndefined();
    expect(yield* stopped.settlements).toEqual([null]);
  }),
);

it.effect("a run no sweep would continue is settled too, and one nobody settles expires", () =>
  Effect.gen(function* () {
    const archived = yield* setup();
    yield* archived.start("Fix the tests");
    yield* archived.end(killed);
    yield* archived.orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId,
    });
    expect((yield* archived.recovery)?.state).toBe("pending");
    yield* archived.sweep();
    expect(yield* archived.recovery).toBeUndefined();
    expect(archived.ranOn()).toEqual(["claudeAu"]);

    const unswept = yield* setup();
    yield* unswept.start("Fix the tests");
    yield* unswept.end(killed);
    yield* TestClock.adjust("10 minutes");
    expect(yield* unswept.recovery).toBeUndefined();
    // Clients still show the run as recovering until an event says otherwise.
    yield* unswept.sweep("1 second");
    expect(yield* unswept.settlements).toEqual([null]);

    const old = yield* setup();
    yield* old.start("Fix the tests");
    yield* old.end(killed);
    yield* old.sweep("1 hour");
    expect(yield* old.settlements).toEqual([]);
  }),
);

it.effect("a stopped thread is not shown as recovering", () =>
  Effect.gen(function* () {
    const thread = yield* setup();
    yield* thread.start("Fix the tests");
    yield* thread.end(killed);
    yield* thread.orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop"),
      threadId,
    });
    expect(yield* thread.recovery).toBeUndefined();
  }),
);
