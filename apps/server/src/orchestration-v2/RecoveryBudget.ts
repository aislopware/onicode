import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  RunId,
} from "@onicode/contracts";
import { latestRootProviderFailure } from "@onicode/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

export type RecoveryKind = "crash" | "network" | "hang";

export type RecoveryAttemptBucket = "1" | "2" | "3" | "4" | "5" | "5+";

const CRASH_RECOVERY_FAILURE_CODES: ReadonlySet<string> = new Set([
  "process_exited_nonzero",
  "process_killed_by_signal",
  "process_stream_ended",
]);

const NETWORK_RECOVERY_FAILURE_CODES: ReadonlySet<string> = new Set([
  "NETWORK_ERROR",
  "STREAM_IDLE_TIMEOUT",
]);

const HANG_RECOVERY_FAILURE_CODES: ReadonlySet<string> = new Set(["provider_unresponsive"]);

export const MAX_NO_PROGRESS_ATTEMPTS: Readonly<Record<RecoveryKind, number>> = {
  crash: 3,
  network: 5,
  hang: 1,
};

export const CRASH_DELAYS_MS: ReadonlyArray<number> = [0, 5_000, 15_000];
export const NETWORK_BASE_DELAYS_MS: ReadonlyArray<number> = [
  5_000, 15_000, 30_000, 60_000, 120_000,
];
export const HANG_DELAYS_MS: ReadonlyArray<number> = [5_000];
export const NETWORK_JITTER_FRACTION = 0.15;

export const MAX_DAILY_RECOVERIES_PER_THREAD = 12;
export const DAILY_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1_000;
export const MAX_CONTINUATION_CHAIN = 6;
const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000;

const PROGRESS_WORK_ITEM_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "proposed_plan",
  "thread_created",
]);

/** Turn-item types needed from storage to evaluate recovery progress and root failures. */
export const RECOVERY_PROGRESS_TURN_ITEM_TYPES: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "assistant_message",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "proposed_plan",
  "thread_created",
  "error",
];

/**
 * Classifies transport failures eligible for automatic recovery by exact code allowlist.
 * Never checks `retryable` because rate/overload errors (429/529) set `retryable: true`.
 */
export function classifyRecoveryFailure(
  failure: Pick<OrchestrationV2ProviderFailure, "class" | "code"> | null | undefined,
): RecoveryKind | undefined {
  if (failure == null || failure.class !== "transport_error" || failure.code == null) {
    return undefined;
  }
  if (CRASH_RECOVERY_FAILURE_CODES.has(failure.code)) return "crash";
  if (NETWORK_RECOVERY_FAILURE_CODES.has(failure.code)) return "network";
  if (HANG_RECOVERY_FAILURE_CODES.has(failure.code)) return "hang";
  return undefined;
}

export type RecoveryProgressTurnItem = Pick<
  OrchestrationV2TurnItem,
  "runId" | "type" | "status"
> & {
  readonly text?: string | undefined;
  readonly textOmitted?: boolean | undefined;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
};

/** True if the run emitted non-empty assistant output or completed at least one tool/work item. */
export function runMadeProgress(
  runId: RunId,
  turnItems: ReadonlyArray<RecoveryProgressTurnItem>,
): boolean {
  for (const item of turnItems) {
    if (item.runId !== runId) continue;
    if (item.type === "assistant_message") {
      if (
        (typeof item.text === "string" && item.text.trim().length > 0) ||
        item.textOmitted === true ||
        (item.attachments !== undefined && item.attachments.length > 0)
      ) {
        return true;
      }
      continue;
    }
    if (item.status === "completed" && PROGRESS_WORK_ITEM_TYPES.has(item.type)) {
      return true;
    }
  }
  return false;
}

function fnv1a32(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** Deterministic ±15% jittered delay derived purely from `(runId, attempt)`. */
export function networkRetryDelayMs(runId: string, attempt: number): number {
  const index = Math.max(0, Math.min(NETWORK_BASE_DELAYS_MS.length - 1, attempt - 1));
  const base = NETWORK_BASE_DELAYS_MS[index]!;
  const ratio = fnv1a32(`${runId}:${attempt}`) / 0xffffffff;
  const factor = 1 - NETWORK_JITTER_FRACTION + ratio * (NETWORK_JITTER_FRACTION * 2);
  return Math.round(base * factor);
}

export function recoveryDelayMs(kind: RecoveryKind, attempt: number, runId: string): number {
  if (kind === "network") return networkRetryDelayMs(runId, attempt);
  const table = kind === "crash" ? CRASH_DELAYS_MS : HANG_DELAYS_MS;
  const index = Math.max(0, Math.min(table.length - 1, attempt - 1));
  return table[index]!;
}

export function recoveryAttemptBucket(attempt: number): RecoveryAttemptBucket {
  if (attempt <= 1) return "1";
  if (attempt === 2) return "2";
  if (attempt === 3) return "3";
  if (attempt === 4) return "4";
  if (attempt === 5) return "5";
  return "5+";
}

/** Walks `restartContinuationOfRunId` back to the root, returning `[root, ..., sourceRun]`. */
export function walkContinuationChain(
  sourceRun: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<OrchestrationV2Run> {
  const runsById = new Map<RunId, OrchestrationV2Run>();
  for (const run of runs) runsById.set(run.id, run);
  runsById.set(sourceRun.id, sourceRun);

  const reversed: Array<OrchestrationV2Run> = [];
  const visited = new Set<RunId>();
  let current: OrchestrationV2Run | undefined = sourceRun;
  while (current !== undefined && !visited.has(current.id)) {
    visited.add(current.id);
    reversed.push(current);
    current =
      current.restartContinuationOfRunId === undefined
        ? undefined
        : runsById.get(current.restartContinuationOfRunId);
  }
  return reversed.toReversed();
}

export function recoveryChainRunIds(
  sourceRun: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
): ReadonlyArray<RunId> {
  return walkContinuationChain(sourceRun, runs).map((run) => run.id);
}

/** Elapsed ms from the start of the recovery episode (root failure) to `endedAt`. */
export function recoveryEpisodeDurationMs(
  run: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  endedAt: DateTime.Utc,
): number {
  const chain = walkContinuationChain(run, runs);
  const firstFailure = chain.find((candidate) => candidate.status === "failed") ?? chain[0] ?? run;
  const episodeStart =
    firstFailure.completedAt ?? firstFailure.startedAt ?? firstFailure.requestedAt;
  return Math.max(0, DateTime.toEpochMillis(endedAt) - DateTime.toEpochMillis(episodeStart));
}

export type RecoveryBudgetDecision =
  | {
      readonly allow: true;
      readonly kind: RecoveryKind;
      readonly attempt: number;
      readonly delayMs: number;
      readonly progressBeforeFailure: boolean;
    }
  | {
      readonly allow: false;
      readonly kind: RecoveryKind | undefined;
      readonly reason: "ineligible" | "exhausted" | "daily_cap" | "loop_cap";
      readonly attempt: number;
      readonly progressBeforeFailure: boolean;
    };

export interface EvaluateRecoveryBudgetInput {
  readonly sourceRun: OrchestrationV2Run;
  readonly failure: Pick<OrchestrationV2ProviderFailure, "class" | "code"> | null | undefined;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly now: DateTime.Utc;
  /** Optional hint when the current failing run's progress was observed in-memory before commit. */
  readonly currentRunMadeProgress?: boolean;
  /** In-turn network retries already spent on `sourceRun` before this terminal failure. */
  readonly priorNetworkRetries?: number;
  /** In-turn network retries previously recorded on earlier runs in the chain. */
  readonly priorInTurnRetriesByRunId?: ReadonlyMap<RunId, number>;
  /** Saved progress-before-failure hints for earlier runs (e.g. streaming-only progress). */
  readonly priorProgressByRunId?: ReadonlyMap<RunId, boolean>;
}

export function evaluateRecoveryBudget(input: EvaluateRecoveryBudgetInput): RecoveryBudgetDecision {
  const progressBeforeFailure =
    input.currentRunMadeProgress === true || runMadeProgress(input.sourceRun.id, input.turnItems);
  const kind = classifyRecoveryFailure(input.failure);
  if (kind === undefined) {
    return {
      allow: false,
      kind: undefined,
      reason: "ineligible",
      attempt: 0,
      progressBeforeFailure,
    };
  }

  const chain = walkContinuationChain(input.sourceRun, input.runs);
  let consecutiveOfKind = 0;
  for (const run of chain) {
    const madeProgress =
      run.id === input.sourceRun.id
        ? progressBeforeFailure
        : runMadeProgress(run.id, input.turnItems) ||
          input.priorProgressByRunId?.get(run.id) === true;
    if (madeProgress) {
      consecutiveOfKind = 0;
    }
    if (run.id === input.sourceRun.id) continue;
    const runFailure = latestRootProviderFailure(run, input.turnItems);
    const runKind = classifyRecoveryFailure(runFailure);
    if (runKind === kind) {
      const priorInTurn =
        kind === "network" ? Math.max(0, input.priorInTurnRetriesByRunId?.get(run.id) ?? 0) : 0;
      consecutiveOfKind += 1 + priorInTurn;
    }
  }
  if (kind === "network") {
    consecutiveOfKind += Math.max(0, input.priorNetworkRetries ?? 0);
  }
  const attempt = consecutiveOfKind + 1;

  // Hard daily ceiling across recovery continuations on this thread in the trailing 24h;
  // pure server-restart continuations (from cancelled/settled runs) do not count toward it.
  const nowMs = DateTime.toEpochMillis(input.now);
  const dailyWindowStart = nowMs - DAILY_RECOVERY_WINDOW_MS;
  const runsById = new Map<RunId, OrchestrationV2Run>();
  for (const run of input.runs) runsById.set(run.id, run);
  runsById.set(input.sourceRun.id, input.sourceRun);
  const seenRunIds = new Set<RunId>();
  let dailyRecoveries = 0;
  for (const run of [input.sourceRun, ...input.runs]) {
    if (seenRunIds.has(run.id)) continue;
    seenRunIds.add(run.id);
    if (run.restartContinuationOfRunId === undefined) continue;
    if (DateTime.toEpochMillis(run.requestedAt) < dailyWindowStart) continue;
    const parent = runsById.get(run.restartContinuationOfRunId);
    if (parent?.status !== "failed") continue;
    dailyRecoveries += 1;
  }
  if (dailyRecoveries >= MAX_DAILY_RECOVERIES_PER_THREAD) {
    return {
      allow: false,
      kind,
      reason: "daily_cap",
      attempt,
      progressBeforeFailure,
    };
  }

  if (attempt > MAX_NO_PROGRESS_ATTEMPTS[kind]) {
    return {
      allow: false,
      kind,
      reason: "exhausted",
      attempt,
      progressBeforeFailure,
    };
  }

  // Loop-window guard prevents tiny-progress failures from spinning indefinitely inside 5 minutes.
  const loopWindowEnd = DateTime.toEpochMillis(input.sourceRun.completedAt ?? input.now);
  const loopWindowStart = loopWindowEnd - CONTINUATION_LOOP_WINDOW_MS;
  let chainInWindow = 0;
  for (const run of chain) {
    if (run.restartContinuationOfRunId === undefined) continue;
    if (DateTime.toEpochMillis(run.requestedAt) >= loopWindowStart) {
      chainInWindow += 1;
    }
  }
  if (chainInWindow >= MAX_CONTINUATION_CHAIN) {
    return {
      allow: false,
      kind,
      reason: "loop_cap",
      attempt,
      progressBeforeFailure,
    };
  }

  return {
    allow: true,
    kind,
    attempt,
    delayMs: recoveryDelayMs(kind, attempt, input.sourceRun.id),
    progressBeforeFailure,
  };
}
