import { CommandId, MessageId } from "@onicode/contracts/baseSchemas";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import type {
  OrchestrationV2Command,
  OrchestrationV2ProviderFailure,
  OrchestrationV2TurnItem,
} from "@onicode/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { SettledRunRecovery } from "@onicode/contracts/providerPool";
import { buildFailoverContinuationPrompt } from "@onicode/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  classifyPoolFailureSignal,
  isTransientPoolFailure,
  type PoolFailureSignalKind,
} from "../provider/poolFailureClassifier.ts";
import type {
  FailoverTargetSelection,
  ProviderPoolRouterShape,
} from "../provider/ProviderPoolRouter.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import type { ProjectionFailoverCandidate } from "./ProjectionStore.ts";
import { CONTINUE_PROMPT } from "./RestartBackgroundNote.ts";
import { CONTINUE_WITHIN_MS } from "./runRecovery.ts";

const MINUTE_MS = 60_000;
/** Waits before each retry on the same account, counted since the agent last got something done. */
const RETRY_DELAYS_MS = [5_000, MINUTE_MS] as const;
/** A bare 429 needs longer than a crash, and its second one closes the account. */
const RATE_LIMIT_RETRY_DELAY_MS = MINUTE_MS;
const CHAIN_WINDOW_MS = 60 * MINUTE_MS;
const MAX_CHAIN_RUNS_IN_WINDOW = 12;
/** Accounts can refuse one after the other, and again after a wrong reset time, but not forever. */
const MAX_FRUITLESS_RUNS = 8;

export type PoolContinuationPlan =
  | {
      readonly type: "start";
      readonly signal: PoolFailureSignalKind;
      readonly modelSelection: ModelSelection;
      /** Set when a pool picked the account; its reservation is still held. */
      readonly target?: FailoverTargetSelection;
    }
  | {
      readonly type: "wait";
      readonly signal: PoolFailureSignalKind;
      /** `null` when only an event can change the answer. */
      readonly untilMs: number | null;
      readonly reason: string;
    }
  | { readonly type: "stop"; readonly reason: string };

/** Whether a waiting run starts soon enough that its failure is not worth reporting. */
export function continuationIsClose(
  plan: Exclude<PoolContinuationPlan, { readonly type: "start" }>,
  nowMs: number,
): boolean {
  return (
    plan.type === "wait" &&
    // A child's own limit resume has always been reported to its parent as a failure first.
    plan.reason !== "resumes-at-reset" &&
    (plan.reason === "background-work" ||
      plan.reason === "restart-continuation" ||
      (plan.untilMs !== null && plan.untilMs - nowMs <= CONTINUE_WITHIN_MS))
  );
}

/**
 * What clients should read about a failed run that did not start again now, or `null` while it is
 * still worth calling recovering.
 */
export function settleRunRecovery(
  plan: PoolContinuationPlan,
  failedAtMs: number,
  nowMs: number,
): Pick<SettledRunRecovery, "waitingUntil"> | null {
  if (
    plan.type === "wait" &&
    plan.untilMs !== null &&
    plan.untilMs - failedAtMs > CONTINUE_WITHIN_MS
  ) {
    return { waitingUntil: DateTime.formatIso(DateTime.makeUnsafe(plan.untilMs)) };
  }
  const recovering =
    plan.type === "start" ||
    (plan.type === "wait" &&
      (plan.untilMs !== null ||
        plan.reason === "background-work" ||
        plan.reason === "restart-continuation"));
  return recovering && nowMs - failedAtMs < CONTINUE_WITHIN_MS ? null : { waitingUntil: null };
}

/** Runs at the end of the chain that continued the request without getting anything done. */
function fruitlessContinuations(chain: ProjectionFailoverCandidate["chain"]): number {
  let count = 0;
  for (let index = chain.length - 1; index > 0; index -= 1) {
    if (chain[index]!.progressed) break;
    count += 1;
  }
  return count;
}

export type PoolContinuationRouter = Pick<
  ProviderPoolRouterShape,
  | "routeFor"
  | "accountReadiness"
  | "recordFailure"
  | "selectFailoverTarget"
  | "earliestResetForPool"
>;

/**
 * Marks the account a run failed on. Returns what the failure says about it and whether it closed
 * the account, or `null` when it says nothing. The run-end reaction records this too, but it can
 * still be on its way.
 */
export const recordAccountFailure = Effect.fn("poolContinuation.recordAccountFailure")(function* (
  router: Pick<ProviderPoolRouterShape, "recordFailure">,
  input: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly failure: OrchestrationV2ProviderFailure;
    readonly failedAtMs: number;
  },
) {
  const { failure, ...run } = input;
  const signal = classifyPoolFailureSignal(failure, run.failedAtMs);
  if (signal === null || isTransientPoolFailure(signal)) return null;
  const kind = signal as Exclude<typeof signal, "crash" | "network" | "hang" | "provider_error">;
  const closed = yield* router.recordFailure({
    ...run,
    kind,
    resetAtMs: Date.parse(failure.resetAt ?? "") || null,
  });
  return { kind, closed };
});

interface PlanInput {
  readonly candidate: ProjectionFailoverCandidate;
  readonly nowMs: number;
  readonly autoResumeLimitedThreads: boolean;
  readonly router: PoolContinuationRouter | undefined;
  readonly activeRunsByInstance: ReadonlyMap<ProviderInstanceId, number> | undefined;
}

/* `planPoolContinuation` owns the span. */
const decide = Effect.fnUntraced(function* (input: PlanInput) {
  const { candidate, nowMs, router } = input;
  const { failure, failedAtMs, failedRun, chain, message } = candidate;
  const stop = (reason: string): PoolContinuationPlan => ({ type: "stop", reason });
  const reported = classifyPoolFailureSignal(failure, failedAtMs);
  if (reported === null) return stop("not-recoverable");
  if (candidate.blockedBy !== null) return stop(candidate.blockedBy);
  if (candidate.stopRequested) return stop("user-stopped");
  if (message === null) return stop("maintenance-command");
  const isCompaction = isNativeMaintenanceCommand(message);
  // The messages behind a compaction run on the thread's account, whichever refused it.
  if (!isCompaction && candidate.providerInstanceId !== failedRun.providerInstanceId) {
    return stop("account-changed");
  }
  const recovery =
    candidate.limitRecovery?.runId === failedRun.id ? candidate.limitRecovery : undefined;
  // With the setting on, only cancelling the resume of this very run stores `false`.
  if (input.autoResumeLimitedThreads && recovery?.autoResume === false) {
    return stop("auto-resume-cancelled");
  }
  const wait = (reason: string, untilMs: number | null = null): PoolContinuationPlan => ({
    type: "wait",
    signal: reported,
    untilMs,
    reason,
  });
  if (candidate.continuationPending) return wait("restart-continuation");
  if (candidate.hasPendingBackgroundTasks) return wait("background-work");

  const recentRuns = chain.filter(
    (link) => link.completedAtMs !== null && nowMs - link.completedAtMs < CHAIN_WINDOW_MS,
  );
  const fruitless = fruitlessContinuations(chain);
  if (recentRuns.length >= MAX_CHAIN_RUNS_IN_WINDOW || fruitless >= MAX_FRUITLESS_RUNS) {
    return stop("too-many-attempts");
  }
  const overdue = nowMs - failedAtMs > CONTINUE_WITHIN_MS;
  const account = {
    instanceId: failedRun.providerInstanceId,
    model: failedRun.modelSelection.model,
  };
  const pool = {
    currentSelection: candidate.modelSelection,
    accountRouting: candidate.accountRouting,
    projectId: candidate.projectId,
  };
  const route = yield* (
    router?.routeFor({
      instanceId: candidate.providerInstanceId,
      accountRouting: candidate.accountRouting,
      projectId: candidate.projectId,
    }) ?? Effect.succeed({ mode: "pinned" } as const)
  );
  const canMove = route.mode === "auto" && route.autoFailover;
  const autoResume = input.autoResumeLimitedThreads || recovery?.autoResume === true;
  const evidence =
    router === undefined
      ? null
      : yield* recordAccountFailure(router, { ...account, failure, failedAtMs });
  // Enough bare 429s in a row close the account like a spent plan. A mark can be lifted early, but
  // an announced wait still holds.
  const signal =
    reported === "limit" &&
    (evidence?.closed === true ||
      (candidate.runRecovery?.runId === failedRun.id &&
        candidate.runRecovery.waitingUntil !== null))
      ? "quota"
      : reported;
  const retriesSoon = isTransientPoolFailure(signal) || signal === "limit";

  const snoozedUntilMs =
    candidate.snoozedUntil === null ? 0 : DateTime.toEpochMillis(candidate.snoozedUntil);
  // A limit snooze ends at the failed account's own reset, and another account may be ready sooner.
  if (snoozedUntilMs > nowMs && snoozedUntilMs !== Date.parse(recovery?.resetAt ?? "")) {
    // After a long snooze only a limit is resumed, or a message that a compaction held up.
    const resumesLater = autoResume && (signal === "quota" || (isCompaction && evidence !== null));
    return resumesLater || snoozedUntilMs - failedAtMs <= CONTINUE_WITHIN_MS
      ? wait("snoozed", snoozedUntilMs)
      : stop("snoozed");
  }
  if (isCompaction) {
    // Nothing is left to continue: only the messages behind it wait for an account.
    if (router === undefined || evidence === null || (overdue && !autoResume)) {
      return stop("maintenance-command");
    }
    const current = {
      instanceId: candidate.providerInstanceId,
      model: candidate.modelSelection.model,
    };
    const earliest = canMove
      ? yield* router.earliestResetForPool({
          currentInstanceId: current.instanceId,
          model: current.model,
          accountRouting: candidate.accountRouting,
          projectId: candidate.projectId,
        })
      : null;
    const untilMs = canMove
      ? Date.parse(earliest?.resetsAt ?? "") || null
      : // A sign-in or a new model opens the account, at a time nobody knows.
        signal === "quota" || signal === "limit"
        ? (yield* router.accountReadiness(current)).readyAtMs
        : null;
    // The wait ends early when an account is ready now, so a late reset does not rule it out yet.
    return wait("queue-behind-compaction", untilMs);
  }
  const move = (excludeCurrent: boolean) =>
    router === undefined
      ? Effect.succeed(null)
      : router.selectFailoverTarget({
          ...pool,
          excludeCurrent,
          activeRunsByInstance: input.activeRunsByInstance,
        });
  const startOn = (target: FailoverTargetSelection): PoolContinuationPlan => ({
    type: "start",
    signal: reported,
    modelSelection: target.targetModelSelection,
    target,
  });
  const startHere: PoolContinuationPlan = {
    type: "start",
    signal: reported,
    modelSelection: candidate.modelSelection,
  };

  if (retriesSoon) {
    if (overdue) return stop("too-old");
    // An undelivered result wake has its own retry, which also returns the result to its task.
    if (message.delegatedCompletion !== undefined && !candidate.promptAnswered) {
      return stop("result-wake-retries-itself");
    }
    if (fruitless < RETRY_DELAYS_MS.length) {
      // Right after a start the account may not be loaded, and then nobody knows if it is closed.
      const readiness =
        signal === "limit" && router !== undefined ? yield* router.accountReadiness(account) : null;
      if (readiness?.ready === false && readiness.readyAtMs === null) {
        return wait("account-not-ready");
      }
      const delayMs = signal === "limit" ? RATE_LIMIT_RETRY_DELAY_MS : RETRY_DELAYS_MS[fruitless]!;
      return failedAtMs + delayMs > nowMs ? wait("retry-delay", failedAtMs + delayMs) : startHere;
    }
    // A process that keeps dying here may be this account's own setup, so another one gets a try.
    const movedAlready = chain.some((link) => link.providerInstanceId !== account.instanceId);
    if (signal !== "crash" || !canMove || movedAlready) return stop("retries-spent");
    const target = yield* move(true);
    return target === null ? stop("retries-spent") : startOn(target);
  }

  if (canMove) {
    // Moving right away is failover; starting hours later is a resume, which the user can turn off.
    if (overdue && !(signal === "quota" && autoResume)) return stop("too-old");
    const target = yield* move(signal === "quota" && !autoResume);
    if (target !== null) return startOn(target);
    const earliest =
      signal === "quota"
        ? yield* router!.earliestResetForPool({
            currentInstanceId: account.instanceId,
            model: account.model,
            accountRouting: candidate.accountRouting,
            projectId: candidate.projectId,
          })
        : null;
    const resetMs = earliest === null ? null : Date.parse(earliest.resetsAt);
    // By then it would be a resume, so it must not be announced.
    if (!autoResume && resetMs !== null && resetMs - failedAtMs > CONTINUE_WITHIN_MS) {
      return stop("auto-resume-off");
    }
    return wait("no-account-ready", resetMs);
  }
  if (signal !== "quota") return stop("needs-user");
  if (!autoResume) return stop("auto-resume-off");
  // `usageLimitRecovery` arms and resumes a limit that names its reset, but never a 429.
  const resetMs = Date.parse(failure.resetAt ?? "");
  if (reported === "quota" && resetMs > failedAtMs) return wait("resumes-at-reset", resetMs);
  if (router === undefined) return stop("auto-resume-off");
  const readiness = yield* router.accountReadiness(account);
  return readiness.ready ? startHere : wait("account-limited", readiness.readyAtMs);
});

/**
 * Decides whether the server continues a failed run by itself, when, and on which account.
 *
 * A failure that says nothing about the account is retried in place. A spent, signed-out or
 * model-less account is marked, and an Auto thread moves to the next one. Health marks decide which
 * accounts can run, so an account that already refused this thread is used again once it recovers.
 */
export const planPoolContinuation = Effect.fn("poolContinuation.plan")(function* (
  input: PlanInput,
) {
  const plan = yield* decide(input);
  yield* Effect.annotateCurrentSpan({
    "orchestration_v2.thread_id": input.candidate.id,
    "orchestration_v2.run_id": input.candidate.failedRun.id,
    "provider_pool.plan": plan.type,
    "provider_pool.reason": plan.type === "start" ? plan.signal : plan.reason,
    "provider_pool.moves": plan.type === "start" && plan.target?.sameAccountResume === false,
  });
  return plan;
});

const RETRY_SUMMARY: Record<PoolFailureSignalKind, string> = {
  crash: "Retried after the agent process stopped",
  network: "Retried after the connection to the provider dropped",
  hang: "Retried after the agent stopped responding",
  provider_error: "Retried after a provider error",
  limit: "Retried after a rate limit",
  quota: "Resumed after the usage limit reset",
  auth: "Resumed after sign-in",
  model_unavailable: "Resumed on an available model",
};

const MOVE_REASON: Record<PoolFailureSignalKind, string> = {
  crash: "the agent process kept stopping",
  network: "the connection kept dropping",
  hang: "the agent stopped responding",
  provider_error: "provider error",
  limit: "rate limit",
  quota: "usage limit reached",
  auth: "sign-in needed",
  model_unavailable: "model not available",
};

const ERROR_REPLY = /^\s*(?:⚠ |API Error:|Failed to authenticate\. |You've hit your [^\n]*limit)/u;

/** Whether an item is the error that ended a turn, which agents print as a reply. */
const isProviderErrorReply = (item: OrchestrationV2TurnItem) =>
  item.type === "assistant_message" && ERROR_REPLY.test(item.text);

/** The command that continues a failed run as planned. */
export function poolContinuationCommand(input: {
  readonly candidate: ProjectionFailoverCandidate;
  readonly plan: Extract<PoolContinuationPlan, { readonly type: "start" }>;
  readonly failedRunItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> {
  const { candidate, plan } = input;
  const { failedRun, message, requestMessage } = candidate;
  const moved = plan.target !== undefined && !plan.target.sameAccountResume;
  // Nothing came back, so the agent may never have seen the prompt: send it again as it was.
  const resend = !candidate.promptAnswered && message !== null;
  const losesSession = moved && !plan.target!.continuesNatively;
  const text = resend
    ? message.text
    : losesSession
      ? buildFailoverContinuationPrompt({
          failedAccount: plan.target!.currentName,
          reason: MOVE_REASON[plan.signal],
          requestText:
            requestMessage?.notification === undefined ? requestMessage?.text : undefined,
          failedRunItems: input.failedRunItems.filter((item) => !isProviderErrorReply(item)),
          worktreePath: candidate.worktreePath,
        })
      : CONTINUE_PROMPT;
  const summary = moved
    ? `Moved from ${plan.target!.currentName} to ${plan.target!.targetName}: ${MOVE_REASON[plan.signal]}`
    : RETRY_SUMMARY[plan.signal];
  const id = `pool-continue:${candidate.id}:${failedRun.id}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: candidate.id,
    failoverContinuationOfRunId: failedRun.id,
    automaticContinuation: {
      cause: plan.signal,
      fromInstanceId: failedRun.providerInstanceId,
    },
    modelSelection: plan.modelSelection,
    text,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary,
      detail: text,
    },
    ...(resend && message.context !== undefined ? { context: message.context } : {}),
    // A new session starts from text alone, so the request's files go with it.
    attachments: resend
      ? message.attachments
      : losesSession
        ? (requestMessage?.attachments ?? [])
        : [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
