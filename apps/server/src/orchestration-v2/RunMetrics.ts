import type {
  OrchestrationV2Run,
  OrchestrationV2StoredEvent,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  metricAttributes,
  runDuration,
  runQueueWait,
  runsTotal,
} from "../observability/Metrics.ts";

const REMEMBERED_RUNS = 4096;
// A rollback rewrites runs that already finished, stamping the rollback time as their completion,
// so it is not counted as an outcome. Declared here because ThreadManagementService imports
// EventSink.
const OUTCOMES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

// Provider and server timestamps can disagree. Keep the outcome, not an impossible latency.
const elapsed = (start: DateTime.Utc | null, end: DateTime.Utc | null) =>
  start === null || end === null || DateTime.toEpochMillis(end) < DateTime.toEpochMillis(start)
    ? undefined
    : DateTime.distance(start, end);

export interface RunOutcome {
  readonly runId: RunId;
  readonly attributes: ReturnType<typeof metricAttributes>;
  readonly queueWait: Duration.Duration | undefined;
  readonly duration: Duration.Duration | undefined;
}

/**
 * Finished runs can change again; deduplicate outcomes and use lineage for first subagent runs.
 * A failed lineage lookup must not block commit or publication.
 * `prepare` must read inside the write transaction; `record` must do no I/O under the publish lane,
 * or it can deadlock with a writer holding the connection while waiting for that lane.
 */
export const makeRunOutcomeRecorder = <E>(
  isSubagentThread: (threadId: ThreadId) => Effect.Effect<boolean, E>,
) => {
  const counted = new Set<string>();
  const outcomeOf = (run: OrchestrationV2Run, delegated: boolean): RunOutcome => ({
    runId: run.id,
    attributes: metricAttributes({
      provider: run.providerInstanceId,
      modelFamily: normalizeModelMetricLabel(run.modelSelection.model),
      outcome: run.status,
      delegated,
    }),
    queueWait: elapsed(run.requestedAt, run.startedAt),
    duration: elapsed(run.startedAt, run.completedAt),
  });
  const isDelegatedThread = (threadId: ThreadId) =>
    isSubagentThread(threadId).pipe(Effect.orElseSucceed(() => false));
  // Untraced: these run for every committed batch or run reaction inside that operation's span.
  // Never reads or writes `counted`, so a transaction that rolls back reserves nothing.
  const prepare = Effect.fnUntraced(function* (events: ReadonlyArray<OrchestrationV2StoredEvent>) {
    const outcomes: Array<RunOutcome> = [];
    // Every finished run is prepared, in order, even one already counted: an earlier outcome in
    // this batch may evict it before `record` reaches it, so only `record` decides what counts.
    // Only the lineage read is shared.
    const delegatedThreads = new Map<ThreadId, boolean>();
    for (const { event } of events) {
      if (event.type !== "run.updated") continue;
      const run = event.payload;
      if (!OUTCOMES.has(run.status)) continue;
      // Its turn-end capture can still settle it as stopped; one that gives up is `recordFinal`.
      if (run.status === "completed" && run.checkpointId === null) continue;
      let delegated = run.delegatedTaskId !== undefined || delegatedThreads.get(run.threadId);
      if (delegated === undefined) {
        delegated = yield* isDelegatedThread(run.threadId);
        delegatedThreads.set(run.threadId, delegated);
      }
      outcomes.push(outcomeOf(run, delegated));
    }
    return outcomes;
  });
  // Uninterruptible so a run is never marked counted with only part of its measurements.
  const record = Effect.fnUntraced(function* (outcomes: ReadonlyArray<RunOutcome>) {
    for (const outcome of outcomes) {
      // Concurrent writers can prepare the same run; the first to publish counts it.
      if (counted.has(outcome.runId)) continue;
      counted.add(outcome.runId);
      if (counted.size > REMEMBERED_RUNS) counted.delete(counted.values().next().value!);
      yield* Metric.update(Metric.withAttributes(runsTotal, outcome.attributes), 1);
      if (outcome.queueWait !== undefined) {
        yield* Metric.update(
          Metric.withAttributes(runQueueWait, outcome.attributes),
          outcome.queueWait,
        );
      }
      if (outcome.duration !== undefined) {
        yield* Metric.update(
          Metric.withAttributes(runDuration, outcome.attributes),
          outcome.duration,
        );
      }
    }
  }, Effect.uninterruptible);
  /** Counts a run no later update settles. It reads, so never call it under the publish lane. */
  const recordFinal = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    if (counted.has(run.id)) return;
    const delegated = run.delegatedTaskId !== undefined || (yield* isDelegatedThread(run.threadId));
    yield* record([outcomeOf(run, delegated)]);
  });
  return { prepare, record, recordFinal };
};
