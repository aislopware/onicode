import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import { assert, describe, it } from "@effect/vitest";

import {
  CRASH_DELAYS_MS,
  DAILY_RECOVERY_WINDOW_MS,
  HANG_DELAYS_MS,
  MAX_CONTINUATION_CHAIN,
  MAX_DAILY_RECOVERIES_PER_THREAD,
  NETWORK_BASE_DELAYS_MS,
  NETWORK_JITTER_FRACTION,
  classifyRecoveryFailure,
  evaluateRecoveryBudget,
  networkRetryDelayMs,
  recoveryAttemptBucket,
  recoveryDelayMs,
  recoveryEpisodeDurationMs,
  runMadeProgress,
} from "./RecoveryBudget.ts";

const THREAD_ID = ThreadId.make("thread:recovery-budget");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const MODEL_SELECTION = { instanceId: INSTANCE_ID, model: "test-model" };
const BASE_TIME = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");

const atOffset = (offsetMs: number) => DateTime.add(BASE_TIME, { milliseconds: offsetMs });

function makeRun(index: number, overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  const id = overrides.id ?? RunId.make(`run:${index}`);
  const requestedAt = overrides.requestedAt ?? atOffset(index * 1_000);
  const completedAt =
    overrides.completedAt === undefined ? atOffset(index * 1_000 + 500) : overrides.completedAt;
  return {
    id,
    threadId: THREAD_ID,
    ordinal: index,
    providerInstanceId: INSTANCE_ID,
    modelSelection: MODEL_SELECTION,
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${index}`),
    rootNodeId: NodeId.make(`node:root:${index}`),
    activeAttemptId: RunAttemptId.make(`attempt:${index}`),
    status: "failed",
    requestedAt,
    startedAt: requestedAt,
    completedAt,
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeBaseItem(run: OrchestrationV2Run, suffix: string, ordinal: number) {
  return {
    id: TurnItemId.make(`item:${run.id}:${suffix}`),
    threadId: THREAD_ID,
    runId: run.id,
    nodeId: run.rootNodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    updatedAt: run.completedAt ?? run.requestedAt,
  };
}

function makeErrorItem(
  run: OrchestrationV2Run,
  failure: OrchestrationV2ProviderFailure,
  ordinal = 10,
): OrchestrationV2TurnItem {
  return {
    ...makeBaseItem(run, `error:${ordinal}`, ordinal),
    type: "error",
    status: "failed",
    failure,
  };
}

function makeAssistantItem(
  run: OrchestrationV2Run,
  text: string,
  overrides: {
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly streaming?: boolean;
    readonly textOmitted?: true;
  } = {},
): OrchestrationV2TurnItem {
  return {
    ...makeBaseItem(run, "assistant", 2),
    type: "assistant_message",
    status: overrides.status ?? "running",
    messageId: MessageId.make(`assistant:${run.id}`),
    text,
    streaming: overrides.streaming ?? true,
    ...(overrides.textOmitted === true ? { textOmitted: true as const } : {}),
  };
}

function makeCommandItem(
  run: OrchestrationV2Run,
  status: OrchestrationV2TurnItem["status"],
): OrchestrationV2TurnItem {
  return {
    ...makeBaseItem(run, `cmd:${status}`, 3),
    type: "command_execution",
    status,
    input: "ls -la",
  };
}

const crashFailure = (code = "process_exited_nonzero"): OrchestrationV2ProviderFailure => ({
  class: "transport_error",
  code,
  message: "Process exited unexpectedly.",
  retryable: true,
});

const networkFailure = (code = "NETWORK_ERROR"): OrchestrationV2ProviderFailure => ({
  class: "transport_error",
  code,
  message: "Connection reset.",
  retryable: true,
});

const hangFailure = (): OrchestrationV2ProviderFailure => ({
  class: "transport_error",
  code: "provider_unresponsive",
  message: "Provider stopped responding.",
  retryable: true,
});

describe("RecoveryBudget", () => {
  it("classifies transport errors strictly by exact code allowlist and never by retryable", () => {
    assert.equal(classifyRecoveryFailure(crashFailure("process_exited_nonzero")), "crash");
    assert.equal(classifyRecoveryFailure(crashFailure("process_killed_by_signal")), "crash");
    assert.equal(classifyRecoveryFailure(crashFailure("process_stream_ended")), "crash");
    assert.equal(classifyRecoveryFailure(networkFailure("NETWORK_ERROR")), "network");
    assert.equal(classifyRecoveryFailure(networkFailure("STREAM_IDLE_TIMEOUT")), "network");
    assert.equal(classifyRecoveryFailure(hangFailure()), "hang");

    // Rate-limit / overload / auth / unknown failures must never qualify even if retryable: true.
    assert.isUndefined(
      classifyRecoveryFailure({
        class: "usage_limit",
        code: "rate_limited",
      }),
    );
    assert.isUndefined(
      classifyRecoveryFailure({
        class: "provider_error",
        code: "overloaded_529",
      }),
    );
    assert.isUndefined(
      classifyRecoveryFailure({
        class: "provider_error",
        code: "process_exited_nonzero",
      }),
    );
    assert.isUndefined(
      classifyRecoveryFailure({
        class: "transport_error",
        code: "HTTP_429",
      }),
    );
    assert.isUndefined(
      classifyRecoveryFailure({
        class: "transport_error",
        code: "HTTP_529",
      }),
    );
    assert.isUndefined(
      classifyRecoveryFailure({
        class: "permission_error",
        code: "auth_failed",
      }),
    );
    assert.isUndefined(
      classifyRecoveryFailure({
        class: "validation_error",
        code: "unknown_model",
      }),
    );
    assert.isUndefined(classifyRecoveryFailure({ class: "transport_error", code: null }));
    assert.isUndefined(classifyRecoveryFailure(null));
    assert.isUndefined(classifyRecoveryFailure(undefined));
  });

  it("detects real progress only from non-empty assistant output or completed work items", () => {
    const run = makeRun(1);
    const otherRun = makeRun(2);

    assert.isFalse(runMadeProgress(run.id, []));
    // Non-progress items: whitespace assistant text, reasoning, user_message, error/retry, interrupt, running/failed tools.
    assert.isFalse(
      runMadeProgress(run.id, [
        makeAssistantItem(run, "   \n\t  "),
        {
          ...makeBaseItem(run, "reasoning", 1),
          type: "reasoning",
          status: "completed",
          text: "Thinking through the plan...",
        },
        {
          ...makeBaseItem(run, "user", 0),
          type: "user_message",
          status: "completed",
          text: "Do the work",
          attachments: [],
        },
        {
          ...makeBaseItem(run, "interrupt", 4),
          type: "run_interrupt_request",
          status: "completed",
        },
        makeErrorItem(run, networkFailure()),
        makeCommandItem(run, "running"),
        makeCommandItem(run, "failed"),
        makeCommandItem(run, "interrupted"),
        // Progress on another run does not count for this run.
        makeAssistantItem(otherRun, "Other run output"),
        makeCommandItem(otherRun, "completed"),
      ]),
    );

    assert.isTrue(runMadeProgress(run.id, [makeAssistantItem(run, "Partial response")]));
    assert.isTrue(runMadeProgress(run.id, [makeAssistantItem(run, "", { textOmitted: true })]));
    assert.isTrue(runMadeProgress(run.id, [makeCommandItem(run, "completed")]));
    assert.isTrue(
      runMadeProgress(run.id, [
        {
          ...makeBaseItem(run, "file-change", 5),
          type: "file_change",
          status: "completed",
        },
      ]),
    );
    assert.isTrue(
      runMadeProgress(run.id, [
        {
          ...makeBaseItem(run, "tool", 6),
          type: "dynamic_tool",
          status: "completed",
        },
      ]),
    );
  });

  it("computes exact crash/hang schedules and deterministic ±15% jittered network delays", () => {
    assert.deepEqual(
      [1, 2, 3].map((attempt) => recoveryDelayMs("crash", attempt, "run:1")),
      CRASH_DELAYS_MS,
    );
    assert.deepEqual(
      [1].map((attempt) => recoveryDelayMs("hang", attempt, "run:1")),
      HANG_DELAYS_MS,
    );

    for (let attempt = 1; attempt <= NETWORK_BASE_DELAYS_MS.length; attempt += 1) {
      const base = NETWORK_BASE_DELAYS_MS[attempt - 1]!;
      const delay = networkRetryDelayMs("run:abc", attempt);
      // Determinism: identical inputs always produce the exact same delay.
      assert.equal(delay, networkRetryDelayMs("run:abc", attempt));
      assert.isAtLeast(delay, Math.round(base * (1 - NETWORK_JITTER_FRACTION)));
      assert.isAtMost(delay, Math.round(base * (1 + NETWORK_JITTER_FRACTION)));
    }
    // Distinct run ids spread jitter instead of returning a constant value.
    const samples = new Set(
      Array.from({ length: 20 }, (_, index) => networkRetryDelayMs(`run:spread:${index}`, 1)),
    );
    assert.isAbove(samples.size, 1);

    assert.equal(recoveryAttemptBucket(1), "1");
    assert.equal(recoveryAttemptBucket(2), "2");
    assert.equal(recoveryAttemptBucket(3), "3");
    assert.equal(recoveryAttemptBucket(4), "4");
    assert.equal(recoveryAttemptBucket(5), "5");
    assert.equal(recoveryAttemptBucket(6), "5+");
  });

  it("enforces crash (3), network (5), and hang (1) no-progress budgets", () => {
    // Crash: 3 retries without progress, 4th failure exhausted.
    const crashRuns: Array<OrchestrationV2Run> = [];
    const crashItems: Array<OrchestrationV2TurnItem> = [];
    for (let i = 1; i <= 4; i += 1) {
      const run = makeRun(
        i,
        i > 1 ? { restartContinuationOfRunId: RunId.make(`run:${i - 1}`) } : {},
      );
      crashRuns.push(run);
      crashItems.push(makeErrorItem(run, crashFailure()));
      const decision = evaluateRecoveryBudget({
        sourceRun: run,
        failure: crashFailure(),
        runs: crashRuns,
        turnItems: crashItems,
        now: run.completedAt!,
      });
      if (i <= 3) {
        assert.isTrue(decision.allow);
        if (decision.allow) {
          assert.equal(decision.kind, "crash");
          assert.equal(decision.attempt, i);
          assert.equal(decision.delayMs, CRASH_DELAYS_MS[i - 1]);
          assert.isFalse(decision.progressBeforeFailure);
        }
      } else {
        assert.isFalse(decision.allow);
        if (!decision.allow) {
          assert.equal(decision.reason, "exhausted");
          assert.equal(decision.attempt, 4);
        }
      }
    }

    // Network: 5 retries without progress, 6th failure exhausted.
    const netRuns: Array<OrchestrationV2Run> = [];
    const netItems: Array<OrchestrationV2TurnItem> = [];
    for (let i = 1; i <= 6; i += 1) {
      const run = makeRun(
        i,
        i > 1 ? { restartContinuationOfRunId: RunId.make(`run:${i - 1}`) } : {},
      );
      netRuns.push(run);
      netItems.push(makeErrorItem(run, networkFailure()));
      const decision = evaluateRecoveryBudget({
        sourceRun: run,
        failure: networkFailure(),
        runs: netRuns,
        turnItems: netItems,
        now: run.completedAt!,
      });
      if (i <= 5) {
        assert.isTrue(decision.allow);
        if (decision.allow) {
          assert.equal(decision.kind, "network");
          assert.equal(decision.attempt, i);
          assert.equal(decision.delayMs, networkRetryDelayMs(run.id, i));
        }
      } else {
        assert.isFalse(decision.allow);
        if (!decision.allow) {
          assert.equal(decision.reason, "exhausted");
          assert.equal(decision.attempt, 6);
        }
      }
    }

    // Hang: 1 retry without progress (5s), 2nd failure exhausted.
    const hang1 = makeRun(1);
    const hang2 = makeRun(2, { restartContinuationOfRunId: hang1.id });
    const hangItems = [makeErrorItem(hang1, hangFailure()), makeErrorItem(hang2, hangFailure())];
    const d1 = evaluateRecoveryBudget({
      sourceRun: hang1,
      failure: hangFailure(),
      runs: [hang1],
      turnItems: [hangItems[0]!],
      now: hang1.completedAt!,
    });
    assert.deepEqual(d1, {
      allow: true,
      kind: "hang",
      attempt: 1,
      delayMs: 5_000,
      progressBeforeFailure: false,
    });
    const d2 = evaluateRecoveryBudget({
      sourceRun: hang2,
      failure: hangFailure(),
      runs: [hang1, hang2],
      turnItems: hangItems,
      now: hang2.completedAt!,
    });
    assert.deepEqual(d2, {
      allow: false,
      kind: "hang",
      reason: "exhausted",
      attempt: 2,
      progressBeforeFailure: false,
    });
  });

  it("resets the consecutive no-progress counter whenever a run along the chain made progress", () => {
    const r1 = makeRun(1);
    const r2 = makeRun(2, { restartContinuationOfRunId: r1.id });
    const r3 = makeRun(3, { restartContinuationOfRunId: r2.id });
    const r4 = makeRun(4, { restartContinuationOfRunId: r3.id });
    const items: Array<OrchestrationV2TurnItem> = [
      makeErrorItem(r1, crashFailure()),
      makeErrorItem(r2, crashFailure()),
      makeErrorItem(r3, crashFailure()),
      makeCommandItem(r4, "completed"),
      makeErrorItem(r4, crashFailure()),
    ];
    // Run 4 completed real tool work before crashing, resetting its crash budget to attempt 1.
    const decision = evaluateRecoveryBudget({
      sourceRun: r4,
      failure: crashFailure(),
      runs: [r1, r2, r3, r4],
      turnItems: items,
      now: r4.completedAt!,
    });
    assert.deepEqual(decision, {
      allow: true,
      kind: "crash",
      attempt: 1,
      delayMs: 0,
      progressBeforeFailure: true,
    });
  });

  it("accounts for in-turn priorNetworkRetries so in-turn and run-level retries never multiply", () => {
    const r1 = makeRun(1);
    const exhaustedImmediately = evaluateRecoveryBudget({
      sourceRun: r1,
      failure: networkFailure(),
      runs: [r1],
      turnItems: [makeErrorItem(r1, networkFailure())],
      now: r1.completedAt!,
      priorNetworkRetries: 5,
    });
    assert.deepEqual(exhaustedImmediately, {
      allow: false,
      kind: "network",
      reason: "exhausted",
      attempt: 6,
      progressBeforeFailure: false,
    });

    const partial = evaluateRecoveryBudget({
      sourceRun: r1,
      failure: networkFailure(),
      runs: [r1],
      turnItems: [makeErrorItem(r1, networkFailure())],
      now: r1.completedAt!,
      priorNetworkRetries: 3,
    });
    assert.isTrue(partial.allow);
    if (partial.allow) {
      assert.equal(partial.attempt, 4);
    }

    // Cumulative across chain: r1 spent 2 in-turn + 1 run-level (= 3); r2 spent 2 in-turn (= 5).
    const r2 = makeRun(2, { restartContinuationOfRunId: r1.id });
    const cumulativeExhausted = evaluateRecoveryBudget({
      sourceRun: r2,
      failure: networkFailure(),
      runs: [r1, r2],
      turnItems: [makeErrorItem(r1, networkFailure()), makeErrorItem(r2, networkFailure())],
      now: r2.completedAt!,
      priorNetworkRetries: 2,
      priorInTurnRetriesByRunId: new Map([[r1.id, 2]]),
    });
    assert.deepEqual(cumulativeExhausted, {
      allow: false,
      kind: "network",
      reason: "exhausted",
      attempt: 6,
      progressBeforeFailure: false,
    });
  });

  it("enforces the 5-minute loop_cap and 24-hour daily_cap even when runs make progress", () => {
    // Rapid tiny-progress loop within 5 minutes hits loop_cap at MAX_CONTINUATION_CHAIN.
    const loopRuns: Array<OrchestrationV2Run> = [];
    const loopItems: Array<OrchestrationV2TurnItem> = [];
    for (let i = 1; i <= MAX_CONTINUATION_CHAIN + 1; i += 1) {
      const run = makeRun(i, {
        ...(i > 1 ? { restartContinuationOfRunId: RunId.make(`run:${i - 1}`) } : {}),
        requestedAt: atOffset(i * 10_000),
        completedAt: atOffset(i * 10_000 + 5_000),
      });
      loopRuns.push(run);
      loopItems.push(makeAssistantItem(run, `step ${i}`), makeErrorItem(run, crashFailure()));
    }
    const loopLast = loopRuns.at(-1)!;
    const loopDecision = evaluateRecoveryBudget({
      sourceRun: loopLast,
      failure: crashFailure(),
      runs: loopRuns,
      turnItems: loopItems,
      now: loopLast.completedAt!,
    });
    assert.isFalse(loopDecision.allow);
    if (!loopDecision.allow) {
      assert.equal(loopDecision.reason, "loop_cap");
      assert.equal(loopDecision.attempt, 1);
      assert.isTrue(loopDecision.progressBeforeFailure);
    }

    // Spaced > 5 minutes apart bypasses loop_cap, then hits MAX_DAILY_RECOVERIES_PER_THREAD in 24h.
    const dailyRuns: Array<OrchestrationV2Run> = [];
    const dailyItems: Array<OrchestrationV2TurnItem> = [];
    const stepMs = 15 * 60 * 1_000;
    for (let i = 1; i <= MAX_DAILY_RECOVERIES_PER_THREAD + 1; i += 1) {
      const run = makeRun(i, {
        ...(i > 1 ? { restartContinuationOfRunId: RunId.make(`run:${i - 1}`) } : {}),
        requestedAt: atOffset(i * stepMs),
        completedAt: atOffset(i * stepMs + 5_000),
      });
      dailyRuns.push(run);
      dailyItems.push(makeAssistantItem(run, `progress ${i}`), makeErrorItem(run, crashFailure()));
    }
    const dailyLast = dailyRuns.at(-1)!;
    const dailyDecision = evaluateRecoveryBudget({
      sourceRun: dailyLast,
      failure: crashFailure(),
      runs: dailyRuns,
      turnItems: dailyItems,
      now: dailyLast.completedAt!,
    });
    assert.isFalse(dailyDecision.allow);
    if (!dailyDecision.allow) {
      assert.equal(dailyDecision.reason, "daily_cap");
    }

    // Once older recoveries fall outside the rolling 24h window, recovery is allowed again.
    const nextDayRun = makeRun(MAX_DAILY_RECOVERIES_PER_THREAD + 2, {
      restartContinuationOfRunId: dailyLast.id,
      requestedAt: atOffset(
        DAILY_RECOVERY_WINDOW_MS + (MAX_DAILY_RECOVERIES_PER_THREAD + 2) * stepMs,
      ),
      completedAt: atOffset(
        DAILY_RECOVERY_WINDOW_MS + (MAX_DAILY_RECOVERIES_PER_THREAD + 2) * stepMs + 5_000,
      ),
    });
    const nextDayDecision = evaluateRecoveryBudget({
      sourceRun: nextDayRun,
      failure: crashFailure(),
      runs: [...dailyRuns, nextDayRun],
      turnItems: [
        ...dailyItems,
        makeAssistantItem(nextDayRun, "fresh day"),
        makeErrorItem(nextDayRun, crashFailure()),
      ],
      now: nextDayRun.completedAt!,
    });
    assert.isTrue(nextDayDecision.allow);
  });

  it("resets the consecutive no-progress counter from saved streaming-only priorProgressByRunId hints", () => {
    const r1 = makeRun(1);
    const r2 = makeRun(2, { restartContinuationOfRunId: r1.id });
    const r3 = makeRun(3, { restartContinuationOfRunId: r2.id });
    const r4 = makeRun(4, { restartContinuationOfRunId: r3.id });
    const r5 = makeRun(5, { restartContinuationOfRunId: r4.id });
    // No persisted assistant/tool turnItems on r4 — only an outbox progressBeforeFailure hint.
    const items: Array<OrchestrationV2TurnItem> = [
      makeErrorItem(r1, crashFailure()),
      makeErrorItem(r2, crashFailure()),
      makeErrorItem(r3, crashFailure()),
      makeErrorItem(r4, crashFailure()),
      makeErrorItem(r5, crashFailure()),
    ];
    const withoutHint = evaluateRecoveryBudget({
      sourceRun: r5,
      failure: crashFailure(),
      runs: [r1, r2, r3, r4, r5],
      turnItems: items,
      now: r5.completedAt!,
    });
    assert.isFalse(withoutHint.allow);
    if (!withoutHint.allow) {
      assert.equal(withoutHint.reason, "exhausted");
    }

    const withHint = evaluateRecoveryBudget({
      sourceRun: r5,
      failure: crashFailure(),
      runs: [r1, r2, r3, r4, r5],
      turnItems: items,
      now: r5.completedAt!,
      priorProgressByRunId: new Map([[r4.id, true]]),
    });
    assert.deepEqual(withHint, {
      allow: true,
      kind: "crash",
      attempt: 2,
      delayMs: CRASH_DELAYS_MS[1]!,
      progressBeforeFailure: false,
    });
  });

  it("excludes pure server-restart continuations from the 24h daily recovery cap", () => {
    const stepMs = 15 * 60 * 1_000;
    const runs: Array<OrchestrationV2Run> = [];
    const items: Array<OrchestrationV2TurnItem> = [];
    // 14 server-restart continuations (parent status === "cancelled") inside 24h must not trip daily_cap.
    let index = 1;
    for (let restart = 0; restart < MAX_DAILY_RECOVERIES_PER_THREAD + 2; restart += 1) {
      const cutByRestart = makeRun(index, {
        status: "cancelled",
        requestedAt: atOffset(index * stepMs),
        completedAt: atOffset(index * stepMs + 5_000),
      });
      index += 1;
      const resumed = makeRun(index, {
        status: "completed",
        restartContinuationOfRunId: cutByRestart.id,
        requestedAt: atOffset(index * stepMs),
        completedAt: atOffset(index * stepMs + 5_000),
      });
      index += 1;
      runs.push(cutByRestart, resumed);
    }
    const failingRun = makeRun(index, {
      status: "failed",
      requestedAt: atOffset(index * stepMs),
      completedAt: atOffset(index * stepMs + 5_000),
    });
    runs.push(failingRun);
    items.push(makeErrorItem(failingRun, crashFailure()));

    const decision = evaluateRecoveryBudget({
      sourceRun: failingRun,
      failure: crashFailure(),
      runs,
      turnItems: items,
      now: failingRun.completedAt!,
    });
    assert.deepEqual(decision, {
      allow: true,
      kind: "crash",
      attempt: 1,
      delayMs: CRASH_DELAYS_MS[0]!,
      progressBeforeFailure: false,
    });
  });

  it("computes recovery episode duration from the earliest failed run in the chain", () => {
    const r1 = makeRun(1, { requestedAt: atOffset(0), completedAt: atOffset(10_000) });
    const r2 = makeRun(2, {
      restartContinuationOfRunId: r1.id,
      requestedAt: atOffset(15_000),
      completedAt: atOffset(25_000),
      status: "completed",
    });
    assert.equal(recoveryEpisodeDurationMs(r2, [r1, r2], atOffset(25_000)), 15_000);
  });
});
