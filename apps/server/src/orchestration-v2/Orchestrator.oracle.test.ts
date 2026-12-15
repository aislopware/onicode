// Stateful Deterministic Simulation Testing (DST) oracle for event-sourced `OrchestratorV2`.
// Checks independent state model equivalence, event-log replay equivalence, command idempotency,
// cross-thread receipt conflict rejection, ordinal monotonicity, and cross-provider handoff safety.
import type { RuntimeMode } from "@onicode/contracts";
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  dstModelSelection,
  runOrchestratorDstHistory,
  type DstExecutionReport,
  type DstProviderKey,
  type DstStep,
  type DstThreadSlot,
} from "../../testkit/OrchestratorOracleDriver.ts";

interface ReferenceThreadState {
  exists: boolean;
  providerInstanceId: string | null;
  model: string | null;
  runtimeMode: RuntimeMode | null;
  interactionMode: "default" | "plan" | null;
  archived: boolean;
  pinned: boolean;
  settled: boolean;
  snoozed: boolean;
  activeRuns: number;
  queuedRuns: number;
  completedRuns: number;
  interruptedRuns: number;
  messageCount: number;
  hasCommittedCommand: boolean;
}

function emptyRefThread(): ReferenceThreadState {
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
    activeRuns: 0,
    queuedRuns: 0,
    completedRuns: 0,
    interruptedRuns: 0,
    messageCount: 0,
    hasCommittedCommand: false,
  };
}

function simulateReferenceModel(steps: ReadonlyArray<DstStep>) {
  const threads: [ReferenceThreadState, ReferenceThreadState] = [
    emptyRefThread(),
    emptyRefThread(),
  ];
  const reached = new Set<string>();
  let expectedIdempotencyNoOps = 0;
  let expectedCrossThreadConflicts = 0;
  const expectedLifecycleOutcomes: Array<boolean> = [];

  for (const step of steps) {
    if (step.kind === "advance-clock") continue;
    if (step.kind === "replay-last-same-thread") {
      if (threads[step.slot].hasCommittedCommand) {
        expectedIdempotencyNoOps += 1;
        reached.add("idempotent-replay");
      }
      continue;
    }
    if (step.kind === "replay-cross-thread-conflict") {
      const targetSlot: DstThreadSlot = step.sourceSlot === 0 ? 1 : 0;
      if (threads[step.sourceSlot].hasCommittedCommand && threads[targetSlot].exists) {
        expectedCrossThreadConflicts += 1;
        reached.add("cross-thread-conflict");
      }
      continue;
    }

    const thread = threads[step.slot];
    if (step.kind === "create-thread") {
      if (thread.exists) continue;
      const sel = dstModelSelection(step.provider, "m1");
      thread.exists = true;
      thread.providerInstanceId = sel.instanceId;
      thread.model = sel.model;
      thread.runtimeMode = step.runtimeMode;
      thread.interactionMode = step.interactionMode;
      thread.hasCommittedCommand = true;
      continue;
    }
    if (!thread.exists) continue;

    switch (step.kind) {
      case "set-model": {
        const prevProvider = thread.providerInstanceId;
        const sel = dstModelSelection(step.provider, step.modelTag);
        const instanceChanged = prevProvider !== null && prevProvider !== sel.instanceId;
        if (instanceChanged && thread.activeRuns > 0) {
          expectedLifecycleOutcomes.push(false);
          reached.add("provider-switch-busy-rejected");
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.providerInstanceId = sel.instanceId;
          thread.model = sel.model;
          thread.hasCommittedCommand = true;
          if (instanceChanged) {
            reached.add("provider-switch");
          }
        }
        break;
      }
      case "set-runtime-mode":
        thread.runtimeMode = step.runtimeMode;
        thread.hasCommittedCommand = true;
        break;
      case "set-interaction-mode":
        thread.interactionMode = step.interactionMode;
        thread.hasCommittedCommand = true;
        break;
      case "archive":
        if (thread.archived) {
          expectedLifecycleOutcomes.push(false);
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.archived = true;
          thread.hasCommittedCommand = true;
        }
        break;
      case "unarchive":
        if (!thread.archived) {
          expectedLifecycleOutcomes.push(false);
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.archived = false;
          thread.hasCommittedCommand = true;
        }
        break;
      case "pin":
        if (thread.archived) {
          expectedLifecycleOutcomes.push(false);
        } else {
          expectedLifecycleOutcomes.push(true);
          if (thread.settled) reached.add("pin-promoted-settled");
          thread.pinned = true;
          thread.settled = false;
          thread.snoozed = false;
          thread.hasCommittedCommand = true;
        }
        break;
      case "unpin":
        if (thread.archived) {
          expectedLifecycleOutcomes.push(false);
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.pinned = false;
          thread.hasCommittedCommand = true;
        }
        break;
      case "settle":
        if (thread.archived || thread.activeRuns > 0 || thread.queuedRuns > 0) {
          expectedLifecycleOutcomes.push(false);
          if (thread.activeRuns > 0 || thread.queuedRuns > 0) {
            reached.add("settle-blocked-by-work");
          }
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.settled = true;
          thread.pinned = false;
          thread.snoozed = false;
          thread.hasCommittedCommand = true;
        }
        break;
      case "unsettle":
        if (thread.archived) {
          expectedLifecycleOutcomes.push(false);
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.settled = false;
          thread.hasCommittedCommand = true;
        }
        break;
      case "snooze":
        if (thread.archived || thread.queuedRuns > 0) {
          expectedLifecycleOutcomes.push(false);
          if (thread.queuedRuns > 0) reached.add("snooze-blocked-by-queue");
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.snoozed = true;
          thread.hasCommittedCommand = true;
        }
        break;
      case "unsnooze":
        if (thread.archived) {
          expectedLifecycleOutcomes.push(false);
        } else {
          expectedLifecycleOutcomes.push(true);
          thread.snoozed = false;
          thread.hasCommittedCommand = true;
        }
        break;
      case "dispatch-message": {
        if (thread.archived) break;
        const hasActive = thread.activeRuns > 0;
        if (hasActive && !step.queueIfActive) break;
        const sel = dstModelSelection(step.provider, "m1");
        thread.archived = false;
        thread.settled = false;
        thread.snoozed = false;
        thread.messageCount += 1;
        if (hasActive) {
          thread.queuedRuns += 1;
          reached.add("queued-run");
        } else {
          if (thread.providerInstanceId !== null && thread.providerInstanceId !== sel.instanceId) {
            reached.add("provider-switch");
          }
          thread.providerInstanceId = sel.instanceId;
          thread.model = sel.model;
          thread.activeRuns += 1;
          if (thread.queuedRuns > 0) reached.add("dispatch-with-stale-queue");
        }
        thread.hasCommittedCommand = true;
        break;
      }
      case "complete-active-run":
        if (thread.activeRuns > 0) {
          thread.activeRuns -= 1;
          thread.completedRuns += 1;
          if (thread.completedRuns >= 2) reached.add("cross-provider-handoff-checked");
        }
        break;
      case "interrupt-active-run":
        if (thread.activeRuns > 0) {
          thread.activeRuns -= 1;
          thread.interruptedRuns += 1;
          thread.hasCommittedCommand = true;
          reached.add("interrupted-run");
        }
        break;
    }
  }

  return {
    threads,
    expectedIdempotencyNoOps,
    expectedCrossThreadConflicts,
    expectedLifecycleOutcomes,
    reached,
  };
}

const slotArb = fc.constantFrom<DstThreadSlot>(0, 1);
const providerArb = fc.constantFrom<DstProviderKey>("codex", "claude");
const runtimeModeArb = fc.constantFrom<"full-access" | "approval-required">(
  "full-access",
  "approval-required",
);
const interactionModeArb = fc.constantFrom<"default" | "plan">("default", "plan");

const dstStepArb: fc.Arbitrary<DstStep> = fc.oneof(
  fc.record({
    kind: fc.constant("create-thread" as const),
    slot: slotArb,
    provider: providerArb,
    runtimeMode: runtimeModeArb,
    interactionMode: interactionModeArb,
  }),
  fc.record({
    kind: fc.constant("set-model" as const),
    slot: slotArb,
    provider: providerArb,
    modelTag: fc.constantFrom("m1" as const, "m2" as const),
  }),
  fc.record({
    kind: fc.constant("set-runtime-mode" as const),
    slot: slotArb,
    runtimeMode: runtimeModeArb,
  }),
  fc.record({
    kind: fc.constant("set-interaction-mode" as const),
    slot: slotArb,
    interactionMode: interactionModeArb,
  }),
  fc.record({ kind: fc.constant("archive" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("unarchive" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("pin" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("unpin" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("settle" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("unsettle" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("snooze" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("unsnooze" as const), slot: slotArb }),
  fc.record({
    kind: fc.constant("dispatch-message" as const),
    slot: slotArb,
    provider: providerArb,
    queueIfActive: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("complete-active-run" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("interrupt-active-run" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("replay-last-same-thread" as const), slot: slotArb }),
  fc.record({ kind: fc.constant("replay-cross-thread-conflict" as const), sourceSlot: slotArb }),
  fc.record({ kind: fc.constant("advance-clock" as const) }),
);

interface DstHistory {
  readonly initMode: "empty" | "slot0" | "both";
  readonly steps: ReadonlyArray<DstStep>;
}

const dstHistoryArb: fc.Arbitrary<DstHistory> = fc.record({
  initMode: fc.constantFrom("empty" as const, "slot0" as const, "both" as const),
  steps: fc.array(dstStepArb, { minLength: 1, maxLength: 16 }),
});

function resolveDstSteps(history: DstHistory): ReadonlyArray<DstStep> {
  const prefix: Array<DstStep> = [];
  if (history.initMode === "slot0" || history.initMode === "both") {
    prefix.push({
      kind: "create-thread",
      slot: 0,
      provider: "codex",
      runtimeMode: "full-access",
      interactionMode: "default",
    });
  }
  if (history.initMode === "both") {
    prefix.push({
      kind: "create-thread",
      slot: 1,
      provider: "claude",
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
  }
  return [...prefix, ...history.steps];
}

oracleProperty({
  id: "orchestrator-v2.stateful-dst-invariants",
  law: {
    statement:
      "For every deterministic sequence of thread lifecycle, model/provider-switch, message dispatch, queuing, interruption, completion, clock-advance, same-thread command-replay, and cross-thread command-conflict commands against OrchestratorV2 + EventStoreV2 + ProjectionStoreV2: (1) live thread metadata/settings match the independent reference state machine; (2) replaying the committed EventStore log into a fresh ProjectionStore yields identical projections; (3) same-thread commandId replays are strict no-ops while cross-thread commandId collisions raise OrchestratorCommandIdConflictError; (4) run ordinals remain strictly 1..N monotonic with <=1 active running run; (5) omitOlderCompletedRuns never truncates older completed runs across provider-instance switches.",
    authority:
      "apps/server/src/orchestration-v2 OrchestratorV2 + ProjectionStoreV2 event-sourcing contract",
    limits:
      "Runs with runEffectWorker:false and fake codex/claude adapters so command commit and projection state stay purely deterministic without external provider subprocesses.",
  },
  histories: {
    arbitrary: dstHistoryArb,
    runs: 10,
    fixedSeeds: [42],
    bases: 1,
    states: [
      "provider-switch",
      "queued-run",
      "interrupted-run",
      "idempotent-replay",
      "cross-thread-conflict",
      "cross-provider-handoff-checked",
      "pin-promoted-settled",
      "settle-blocked-by-work",
      "snooze-blocked-by-queue",
      "dispatch-with-stale-queue",
      "provider-switch-busy-rejected",
    ],
    constructed: [
      {
        name: "cross-provider-handoff-and-idempotency-conflicts",
        enters: [
          "provider-switch",
          "queued-run",
          "interrupted-run",
          "idempotent-replay",
          "cross-thread-conflict",
          "cross-provider-handoff-checked",
        ],
        build: (): DstHistory => ({
          initMode: "both",
          steps: [
            { kind: "dispatch-message", slot: 0, provider: "codex", queueIfActive: false },
            { kind: "complete-active-run", slot: 0 },
            { kind: "advance-clock" },
            { kind: "dispatch-message", slot: 0, provider: "codex", queueIfActive: false },
            { kind: "complete-active-run", slot: 0 },
            { kind: "set-model", slot: 0, provider: "claude", modelTag: "m2" },
            { kind: "replay-last-same-thread", slot: 0 },
            { kind: "replay-cross-thread-conflict", sourceSlot: 0 },
            { kind: "dispatch-message", slot: 0, provider: "claude", queueIfActive: true },
            { kind: "dispatch-message", slot: 0, provider: "claude", queueIfActive: true },
            { kind: "interrupt-active-run", slot: 0 },
          ],
        }),
      },
      {
        name: "lifecycle-guards-settle-pin-snooze-and-stale-queue",
        enters: [
          "pin-promoted-settled",
          "settle-blocked-by-work",
          "snooze-blocked-by-queue",
          "dispatch-with-stale-queue",
          "provider-switch-busy-rejected",
        ],
        build: (): DstHistory => ({
          initMode: "slot0",
          steps: [
            { kind: "settle", slot: 0 },
            { kind: "pin", slot: 0 },
            { kind: "dispatch-message", slot: 0, provider: "codex", queueIfActive: false },
            { kind: "set-model", slot: 0, provider: "claude", modelTag: "m1" },
            { kind: "settle", slot: 0 },
            { kind: "dispatch-message", slot: 0, provider: "codex", queueIfActive: true },
            { kind: "snooze", slot: 0 },
            { kind: "interrupt-active-run", slot: 0 },
            { kind: "settle", slot: 0 },
            { kind: "dispatch-message", slot: 0, provider: "claude", queueIfActive: false },
            { kind: "complete-active-run", slot: 0 },
          ],
        }),
      },
    ],
  },
  resolve: (history) => resolveDstSteps(history),
  model: (steps) => simulateReferenceModel(steps),
  reached: (_steps, _trace, expected) => expected.reached,
  driver: async (steps, observe) => {
    try {
      const report = await runOrchestratorDstHistory(steps);
      observe("dst", report);
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation("error", `Orchestrator DST threw: ${String(errorObs.value)}`, "no-throw");
    }
    const actual = observations.find((obs) => obs.checkpoint === "dst")?.value as
      | DstExecutionReport
      | undefined;
    if (actual === undefined) {
      return violation("dst", "missing DST report observation", "dst-present");
    }

    for (const slot of [0, 1] as const) {
      const got = actual.threads[slot];
      const want = expected.threads[slot];
      const mismatch =
        differs("dst", "thread-exists", got.exists, want.exists) ??
        differs("dst", "thread-provider", got.providerInstanceId, want.providerInstanceId) ??
        differs("dst", "thread-model", got.model, want.model) ??
        differs("dst", "thread-runtime-mode", got.runtimeMode, want.runtimeMode) ??
        differs("dst", "thread-interaction-mode", got.interactionMode, want.interactionMode) ??
        differs("dst", "thread-archived", got.archived, want.archived) ??
        differs("dst", "thread-pinned", got.pinned, want.pinned) ??
        differs("dst", "thread-settled", got.settled, want.settled) ??
        differs("dst", "thread-snoozed", got.snoozed, want.snoozed) ??
        differs("dst", "single-active-run", got.activeRunningCount <= 1, true);
      if (mismatch !== undefined) return mismatch;
    }

    return (
      differs(
        "dst",
        "lifecycle-preconditions",
        actual.lifecycleOutcomes,
        expected.expectedLifecycleOutcomes,
      ) ??
      differs("dst", "event-replay-equivalence", actual.replayMatchesLive, true) ??
      differs(
        "dst",
        "command-idempotency-count",
        actual.idempotencyNoOpCount,
        expected.expectedIdempotencyNoOps,
      ) ??
      differs("dst", "command-idempotency-noop", actual.idempotencyViolations, 0) ??
      differs(
        "dst",
        "cross-thread-conflict-count",
        actual.crossThreadConflictCount,
        expected.expectedCrossThreadConflicts,
      ) ??
      differs("dst", "cross-thread-conflict-safety", actual.crossThreadConflictViolations, 0) ??
      differs("dst", "run-ordinal-monotonicity", actual.ordinalsMonotonic, true) ??
      differs(
        "dst",
        "cross-provider-handoff-preserved",
        actual.crossProviderHandoffPreserved,
        true,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-broken-event-replay",
      law: "event-replay-equivalence",
      history: { constructed: "cross-provider-handoff-and-idempotency-conflicts" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "dst"
            ? {
                ...obs,
                value: { ...(obs.value as Record<string, unknown>), replayMatchesLive: false },
              }
            : obs,
        ),
    },
    {
      name: "rejects-truncated-cross-provider-handoff",
      law: "cross-provider-handoff-preserved",
      history: { constructed: "cross-provider-handoff-and-idempotency-conflicts" },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === "dst"
            ? {
                ...obs,
                value: {
                  ...(obs.value as Record<string, unknown>),
                  crossProviderHandoffPreserved: false,
                },
              }
            : obs,
        ),
    },
  ],
});
