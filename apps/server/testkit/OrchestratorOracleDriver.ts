// Deterministic Simulation Testing (DST) driver for `OrchestratorV2` + `EventStoreV2` + `ProjectionStoreV2`.
// Runs each command history in a fresh `:memory:` SQLite database with `TestClock`, replays the committed
// event log into a second independent `ProjectionStoreV2`, and returns pure observation data for oracles.
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2Run,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@onicode/contracts";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import { ClaudeProviderCapabilitiesV2 } from "../src/orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "../src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

export type DstThreadSlot = 0 | 1;
export type DstProviderKey = "codex" | "claude";

export type DstStep =
  | {
      readonly kind: "create-thread";
      readonly slot: DstThreadSlot;
      readonly provider: DstProviderKey;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    }
  | {
      readonly kind: "set-model";
      readonly slot: DstThreadSlot;
      readonly provider: DstProviderKey;
      readonly modelTag: "m1" | "m2";
    }
  | {
      readonly kind: "set-runtime-mode";
      readonly slot: DstThreadSlot;
      readonly runtimeMode: RuntimeMode;
    }
  | {
      readonly kind: "set-interaction-mode";
      readonly slot: DstThreadSlot;
      readonly interactionMode: ProviderInteractionMode;
    }
  | { readonly kind: "archive"; readonly slot: DstThreadSlot }
  | { readonly kind: "unarchive"; readonly slot: DstThreadSlot }
  | { readonly kind: "pin"; readonly slot: DstThreadSlot }
  | { readonly kind: "unpin"; readonly slot: DstThreadSlot }
  | { readonly kind: "settle"; readonly slot: DstThreadSlot }
  | { readonly kind: "unsettle"; readonly slot: DstThreadSlot }
  | { readonly kind: "snooze"; readonly slot: DstThreadSlot }
  | { readonly kind: "unsnooze"; readonly slot: DstThreadSlot }
  | {
      readonly kind: "dispatch-message";
      readonly slot: DstThreadSlot;
      readonly provider: DstProviderKey;
      readonly queueIfActive: boolean;
    }
  | { readonly kind: "complete-active-run"; readonly slot: DstThreadSlot }
  | { readonly kind: "interrupt-active-run"; readonly slot: DstThreadSlot }
  | { readonly kind: "replay-last-same-thread"; readonly slot: DstThreadSlot }
  | { readonly kind: "replay-cross-thread-conflict"; readonly sourceSlot: DstThreadSlot }
  | { readonly kind: "advance-clock" };

export interface DstThreadSummary {
  readonly exists: boolean;
  readonly providerInstanceId: string | null;
  readonly model: string | null;
  readonly runtimeMode: RuntimeMode | null;
  readonly interactionMode: ProviderInteractionMode | null;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly settled: boolean;
  readonly snoozed: boolean;
  readonly runOrdinals: ReadonlyArray<number>;
  readonly runStatuses: ReadonlyArray<string>;
  readonly activeRunningCount: number;
  readonly messageCount: number;
}

export interface DstExecutionReport {
  readonly threads: readonly [DstThreadSummary, DstThreadSummary];
  readonly replayMatchesLive: boolean;
  readonly idempotencyNoOpCount: number;
  readonly idempotencyViolations: number;
  readonly crossThreadConflictCount: number;
  readonly crossThreadConflictViolations: number;
  readonly lifecycleOutcomes: ReadonlyArray<boolean>;
  readonly crossProviderHandoffChecks: number;
  readonly crossProviderHandoffPreserved: boolean;
  readonly ordinalsMonotonic: boolean;
  readonly totalPersistedEvents: number;
}

const CODEX_ID = ProviderInstanceId.make("codex");
const CLAUDE_ID = ProviderInstanceId.make("claude");
const PROJECT_ID = ProjectId.make("project:dst-oracle");
const THREAD_IDS = [ThreadId.make("thread:dst-0"), ThreadId.make("thread:dst-1")] as const;

export function dstModelSelection(
  provider: DstProviderKey,
  modelTag: "m1" | "m2" = "m1",
): ModelSelection {
  return provider === "codex"
    ? { instanceId: CODEX_ID, model: modelTag === "m1" ? "gpt-5.1-codex" : "gpt-5.2-codex" }
    : {
        instanceId: CLAUDE_ID,
        model: modelTag === "m1" ? "claude-sonnet-4-5" : "claude-haiku-4-5",
      };
}

function makeFakeAdapter(provider: DstProviderKey): ProviderAdapter.ProviderAdapterV2["Service"] {
  const instanceId = provider === "codex" ? CODEX_ID : CLAUDE_ID;
  const driver = ProviderDriverKind.make(provider);
  const capabilities =
    provider === "codex" ? CodexProviderCapabilitiesV2 : ClaudeProviderCapabilitiesV2;
  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("DST oracle does not spawn external provider subprocesses"),
  } as ProviderAdapter.ProviderAdapterV2["Service"];
}

function isActiveRunStatus(status: OrchestrationV2Run["status"]): boolean {
  return (
    status === "preparing" || status === "starting" || status === "running" || status === "waiting"
  );
}

function readThreadSnapshot(
  projections: ProjectionStore.ProjectionStoreV2Shape,
  threadId: ThreadId,
) {
  return Effect.gen(function* () {
    const shell = yield* projections.getThreadShell(threadId);
    if (shell === null) {
      return {
        exists: false,
        providerInstanceId: null,
        model: null,
        runtimeMode: null,
        interactionMode: null,
        archived: false,
        pinned: false,
        settled: false,
        snoozed: false,
        runOrdinals: [],
        runStatuses: [],
        activeRunningCount: 0,
        messageCount: 0,
      } satisfies DstThreadSummary;
    }
    const records = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
    const sortedRuns = [...records.runs].sort((a, b) => a.ordinal - b.ordinal);
    return {
      exists: true,
      providerInstanceId: shell.modelSelection.instanceId,
      model: shell.modelSelection.model,
      runtimeMode: shell.runtimeMode,
      interactionMode: shell.interactionMode,
      archived: shell.archivedAt !== null,
      pinned: shell.pinnedAt !== null,
      settled: shell.settledAt !== null,
      snoozed: shell.snoozedUntil !== null,
      runOrdinals: sortedRuns.map((run) => run.ordinal),
      runStatuses: sortedRuns.map((run) => run.status),
      activeRunningCount: sortedRuns.filter((run) => isActiveRunStatus(run.status)).length,
      messageCount: records.messages.length,
    } satisfies DstThreadSummary;
  });
}

function runDstSimulationEffect(steps: ReadonlyArray<DstStep>) {
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const sql = yield* SqlClient.SqlClient;

    let cmdSeq = 0;
    const nextCmdId = (label: string) => CommandId.make(`dst-cmd:${++cmdSeq}:${label}`);
    const lastCommittedBySlot: [
      {
        readonly commandId: CommandId;
        readonly command: Parameters<typeof orchestrator.dispatch>[0];
      } | null,
      {
        readonly commandId: CommandId;
        readonly command: Parameters<typeof orchestrator.dispatch>[0];
      } | null,
    ] = [null, null];

    let idempotencyNoOpCount = 0;
    let idempotencyViolations = 0;
    let crossThreadConflictCount = 0;
    let crossThreadConflictViolations = 0;
    const lifecycleOutcomes: Array<boolean> = [];

    const runLifecycle = (
      slot: DstThreadSlot,
      commandId: CommandId,
      command: Parameters<typeof orchestrator.dispatch>[0],
    ) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(orchestrator.dispatch(command));
        const ok = Exit.isSuccess(exit);
        lifecycleOutcomes.push(ok);
        if (ok) {
          lastCommittedBySlot[slot] = { commandId, command };
        }
      });

    for (const step of steps) {
      if (step.kind === "advance-clock") {
        yield* TestClock.adjust("60 seconds");
        continue;
      }

      if (step.kind === "replay-last-same-thread") {
        const prev = lastCommittedBySlot[step.slot];
        if (prev === null) continue;
        const seqBefore = yield* eventStore.latestSequence();
        const snapBefore = yield* readThreadSnapshot(projections, THREAD_IDS[step.slot]);
        const exit = yield* Effect.exit(orchestrator.dispatch(prev.command));
        const seqAfter = yield* eventStore.latestSequence();
        const snapAfter = yield* readThreadSnapshot(projections, THREAD_IDS[step.slot]);
        idempotencyNoOpCount += 1;
        if (
          Exit.isFailure(exit) ||
          seqAfter !== seqBefore ||
          !NodeUtil.isDeepStrictEqual(snapAfter, snapBefore)
        ) {
          idempotencyViolations += 1;
        }
        continue;
      }

      if (step.kind === "replay-cross-thread-conflict") {
        const targetSlot: DstThreadSlot = step.sourceSlot === 0 ? 1 : 0;
        const prev = lastCommittedBySlot[step.sourceSlot];
        const targetShell = yield* projections.getThreadShell(THREAD_IDS[targetSlot]);
        if (prev === null || targetShell === null) continue;
        const snapBefore = yield* readThreadSnapshot(projections, THREAD_IDS[targetSlot]);
        const exit = yield* Effect.exit(
          orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: prev.commandId,
            threadId: THREAD_IDS[targetSlot],
            modelSelection: dstModelSelection("claude", "m2"),
          }),
        );
        const snapAfter = yield* readThreadSnapshot(projections, THREAD_IDS[targetSlot]);
        crossThreadConflictCount += 1;
        let isExpectedConflict = false;
        if (Exit.isFailure(exit)) {
          const errOpt = Cause.findErrorOption(exit.cause);
          if (
            errOpt._tag === "Some" &&
            errOpt.value._tag === "OrchestratorCommandIdConflictError"
          ) {
            isExpectedConflict = true;
          }
        }
        if (!isExpectedConflict || !NodeUtil.isDeepStrictEqual(snapAfter, snapBefore)) {
          crossThreadConflictViolations += 1;
        }
        continue;
      }

      const threadId = THREAD_IDS[step.slot];
      const existingShell = yield* projections.getThreadShell(threadId);

      if (step.kind === "create-thread") {
        if (existingShell !== null) continue;
        const commandId = nextCmdId("create");
        const command = {
          type: "thread.create" as const,
          commandId,
          threadId,
          projectId: PROJECT_ID,
          title: `DST Thread ${step.slot}`,
          modelSelection: dstModelSelection(step.provider, "m1"),
          runtimeMode: step.runtimeMode,
          interactionMode: step.interactionMode,
          branch: null,
          worktreePath: null,
          createdBy: "user" as const,
          creationSource: "web" as const,
        };
        yield* orchestrator.dispatch(command);
        lastCommittedBySlot[step.slot] = { commandId, command };
        continue;
      }

      if (existingShell === null) continue;

      if (step.kind === "set-model") {
        const commandId = nextCmdId("set-model");
        yield* runLifecycle(step.slot, commandId, {
          type: "thread.model-selection.set",
          commandId,
          threadId,
          modelSelection: dstModelSelection(step.provider, step.modelTag),
        });
      } else if (step.kind === "set-runtime-mode") {
        const commandId = nextCmdId("set-runtime");
        const command = {
          type: "thread.runtime-mode.set" as const,
          commandId,
          threadId,
          runtimeMode: step.runtimeMode,
        };
        yield* orchestrator.dispatch(command);
        lastCommittedBySlot[step.slot] = { commandId, command };
      } else if (step.kind === "set-interaction-mode") {
        const commandId = nextCmdId("set-interaction");
        const command = {
          type: "thread.interaction-mode.set" as const,
          commandId,
          threadId,
          interactionMode: step.interactionMode,
        };
        yield* orchestrator.dispatch(command);
        lastCommittedBySlot[step.slot] = { commandId, command };
      } else if (step.kind === "archive") {
        const commandId = nextCmdId("archive");
        yield* runLifecycle(step.slot, commandId, { type: "thread.archive", commandId, threadId });
      } else if (step.kind === "unarchive") {
        const commandId = nextCmdId("unarchive");
        yield* runLifecycle(step.slot, commandId, {
          type: "thread.unarchive",
          commandId,
          threadId,
        });
      } else if (step.kind === "pin") {
        const commandId = nextCmdId("pin");
        yield* runLifecycle(step.slot, commandId, { type: "thread.pin", commandId, threadId });
      } else if (step.kind === "unpin") {
        const commandId = nextCmdId("unpin");
        yield* runLifecycle(step.slot, commandId, { type: "thread.unpin", commandId, threadId });
      } else if (step.kind === "settle") {
        const commandId = nextCmdId("settle");
        yield* runLifecycle(step.slot, commandId, { type: "thread.settle", commandId, threadId });
      } else if (step.kind === "unsettle") {
        const commandId = nextCmdId("unsettle");
        yield* runLifecycle(step.slot, commandId, {
          type: "thread.unsettle",
          commandId,
          threadId,
          reason: "user",
        });
      } else if (step.kind === "snooze") {
        const now = yield* DateTime.now;
        const snoozedUntil = DateTime.formatIso(DateTime.add(now, { hours: 2 }));
        const commandId = nextCmdId("snooze");
        yield* runLifecycle(step.slot, commandId, {
          type: "thread.snooze",
          commandId,
          threadId,
          snoozedUntil,
        });
      } else if (step.kind === "unsnooze") {
        const commandId = nextCmdId("unsnooze");
        yield* runLifecycle(step.slot, commandId, {
          type: "thread.unsnooze",
          commandId,
          threadId,
          reason: "user",
        });
      } else if (step.kind === "dispatch-message") {
        if (existingShell.archivedAt !== null) continue;
        const records = yield* projections.getThreadRecords(threadId, ["runs"]);
        const hasActive = records.runs.some((run) => isActiveRunStatus(run.status));
        if (hasActive && !step.queueIfActive) continue;
        const commandId = nextCmdId("dispatch");
        const command = {
          type: "message.dispatch" as const,
          commandId,
          threadId,
          messageId: MessageId.make(`dst-msg:${cmdSeq}`),
          text: `Prompt #${cmdSeq}`,
          attachments: [],
          modelSelection: dstModelSelection(step.provider, "m1"),
          dispatchMode: hasActive
            ? ({ type: "queue_after_active" } as const)
            : ({ type: "start_immediately" } as const),
          createdBy: "user" as const,
          creationSource: "web" as const,
        };
        const exit = yield* Effect.exit(orchestrator.dispatch(command));
        if (Exit.isFailure(exit)) {
          return yield* Effect.die(
            new Error(`dispatch-message failed: ${Cause.pretty(exit.cause)}`),
          );
        }
        lastCommittedBySlot[step.slot] = { commandId, command };
      } else if (step.kind === "complete-active-run") {
        const records = yield* projections.getThreadRecords(threadId, ["runs"]);
        const activeRun = records.runs.find((run) => isActiveRunStatus(run.status));
        if (activeRun === undefined) continue;
        const now = yield* DateTime.now;
        const completedRun: OrchestrationV2Run = {
          ...activeRun,
          status: "completed",
          startedAt: activeRun.startedAt ?? now,
          completedAt: now,
        };
        const event = {
          id: EventId.make(`dst-event:complete:${++cmdSeq}`),
          type: "run.updated" as const,
          threadId,
          occurredAt: now,
          payload: completedRun,
        };
        yield* eventStore.append({ events: [event] });
        yield* projections.apply(event);
      } else if (step.kind === "interrupt-active-run") {
        const records = yield* projections.getThreadRecords(threadId, ["runs"]);
        const activeRun = records.runs.find((run) => isActiveRunStatus(run.status));
        if (activeRun === undefined) continue;
        const commandId = nextCmdId("interrupt");
        const command = {
          type: "run.interrupt" as const,
          commandId,
          threadId,
          runId: activeRun.id,
          reason: "user-stop",
          // Hold any queued runs on user Stop so Orchestrator's background run-ended
          // subscriber does not asynchronously race subsequent DST commands.
          holdQueue: true,
        };
        const exit = yield* Effect.exit(orchestrator.dispatch(command));
        if (Exit.isFailure(exit)) {
          return yield* Effect.die(
            new Error(`interrupt-active-run failed: ${Cause.pretty(exit.cause)}`),
          );
        }
        lastCommittedBySlot[step.slot] = { commandId, command };
      }
    }

    // Capture live projections and persisted events inside one SQLite transaction so
    // Orchestrator's background run-ended subscriber cannot commit between the two reads.
    const { liveThreads, persistedEvents } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const liveThreads = [
          yield* readThreadSnapshot(projections, THREAD_IDS[0]),
          yield* readThreadSnapshot(projections, THREAD_IDS[1]),
        ] as const;

        // Invariant 2: Replay every persisted event into an independent `:memory:` ProjectionStoreV2.
        const persistedEvents = yield* Stream.runCollect(eventStore.read());
        return { liveThreads, persistedEvents };
      }),
    );
    const replayDb = SqlitePersistence.layerMemory;
    const replayLayer = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(replayDb),
    );
    const replayedThreads = yield* Effect.gen(function* () {
      const replayStore = yield* ProjectionStore.ProjectionStoreV2;
      for (const stored of persistedEvents) {
        yield* replayStore.apply(stored.event);
      }
      return [
        yield* readThreadSnapshot(replayStore, THREAD_IDS[0]),
        yield* readThreadSnapshot(replayStore, THREAD_IDS[1]),
      ] as const;
    }).pipe(Effect.provide(replayLayer));

    const replayMatchesLive = NodeUtil.isDeepStrictEqual(replayedThreads, liveThreads);

    // Invariant 4: Strict 1..N monotonic run ordinals on every thread.
    const ordinalsMonotonic = liveThreads.every((thread) =>
      thread.runOrdinals.every((ordinal, index) => ordinal === index + 1),
    );

    // Invariant 5: Cross-provider handoff preservation when reading planning records with `omitOlderCompletedRuns`.
    let crossProviderHandoffChecks = 0;
    let crossProviderHandoffPreserved = true;
    for (const [slotIndex, threadId] of THREAD_IDS.entries()) {
      if (!liveThreads[slotIndex]!.exists) continue;
      const records = yield* projections.getThreadRecords(threadId, ["runs"]);
      const completedRuns = records.runs.filter((run) => run.status === "completed");
      if (completedRuns.length >= 2) {
        const firstProvider = completedRuns[0]!.providerInstanceId;
        const otherProvider = firstProvider === CODEX_ID ? CLAUDE_ID : CODEX_ID;
        const planning = yield* projections.getThreadRecords(threadId, ["runs"], {
          recentCommandRuns: {
            keepRunIds: [],
            omitOlderCompletedRuns: true,
            omitOlderCompletedRunsForProviderInstanceId: otherProvider,
          },
        });
        crossProviderHandoffChecks += 1;
        if (planning.runs.length !== records.runs.length) {
          crossProviderHandoffPreserved = false;
        }
      }
    }

    return {
      threads: liveThreads,
      replayMatchesLive,
      idempotencyNoOpCount,
      idempotencyViolations,
      crossThreadConflictCount,
      crossThreadConflictViolations,
      lifecycleOutcomes,
      crossProviderHandoffChecks,
      crossProviderHandoffPreserved,
      ordinalsMonotonic,
      totalPersistedEvents: persistedEvents.length,
    } satisfies DstExecutionReport;
  });
}

export async function runOrchestratorDstHistory(
  steps: ReadonlyArray<DstStep>,
): Promise<DstExecutionReport> {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters([
    makeFakeAdapter("codex"),
    makeFakeAdapter("claude"),
  ]);
  const layerTest = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry({ name: "dst-oracle" }, layerAdapters, {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
    }),
  ).pipe(
    Layer.provideMerge(TestClock.layer()),
    Layer.provideMerge(Logger.layer([], { mergeWithExisting: false })),
  );

  return Effect.runPromise(
    runDstSimulationEffect(steps).pipe(Effect.provide(layerTest), Effect.scoped),
  );
}
