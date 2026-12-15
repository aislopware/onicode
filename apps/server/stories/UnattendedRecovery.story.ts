import { assert, describe, it } from "@effect/vitest";
import {
  NonNegativeInt,
  type OrchestrationV2ProviderFailure,
  ProviderInstanceId,
  type ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { ProviderEventBuilder } from "../testkit/story/ProviderEvents.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const PROVIDERS = [
  { label: "claude", instanceId: "claude", driver: "claudeAgent", model: "claude-sonnet-4-6" },
  { label: "antigravity", instanceId: "antigravity", driver: "antigravity", model: "gemini-3-pro" },
] as const;

type RecoveryProvider = (typeof PROVIDERS)[number];

const makeRecoveryStory = (provider: RecoveryProvider, name: string) =>
  provider.instanceId === "claude"
    ? Story.make({
        name: `unattended-recovery-claude-${name}`,
        // Unattended provider recovery runs independently of server-update restart continuation.
        continueThreadsAfterServerUpdate: false,
        defaultModel: { instanceId: ProviderInstanceId.make("claude"), model: provider.model },
        providers: { claude: { driver: "claudeAgent" } },
      })
    : Story.make({
        name: `unattended-recovery-antigravity-${name}`,
        continueThreadsAfterServerUpdate: false,
        defaultModel: {
          instanceId: ProviderInstanceId.make("antigravity"),
          model: provider.model,
        },
        providers: { antigravity: { driver: "antigravity" } },
      });

const turnFailed = (
  threadId: ThreadId,
  input: {
    readonly message: string;
    readonly class?: OrchestrationV2ProviderFailure["class"];
    readonly code?: string;
    readonly retryable?: boolean;
    readonly promptDropped?: true;
    readonly priorNetworkRetries?: number;
    readonly recoveryBlocked?: boolean;
    readonly threadDisposition?: "reusable" | "broken";
    readonly resetInMs?: number;
    readonly childTurnsContinue?: boolean;
  },
): ProviderEventBuilder => ({
  _tag: "ProviderEventBuilder",
  label: `turn failed (${input.code ?? input.class ?? "provider_error"})`,
  threadId,
  build: Effect.fn("Story.UnattendedRecovery.turnFailed")(function* (turn) {
    const now = yield* DateTime.now;
    return {
      events: [
        {
          type: "turn.terminal",
          driver: turn.driver,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.providerTurnId,
          runOrdinal: turn.runOrdinal,
          failureItemOrdinal: turn.runOrdinal * 100 + 99,
          status: "failed",
          failure: {
            class: input.class ?? "provider_error",
            message: input.message,
            code: input.code ?? null,
            retryable: input.retryable ?? true,
            ...(input.resetInMs === undefined
              ? {}
              : {
                  resetAt: DateTime.formatIso(DateTime.add(now, { milliseconds: input.resetInMs })),
                }),
          },
          threadDisposition: input.threadDisposition ?? "reusable",
          ...(input.promptDropped === true ? { promptDropped: true as const } : {}),
          ...(input.priorNetworkRetries === undefined
            ? {}
            : { priorNetworkRetries: NonNegativeInt.make(input.priorNetworkRetries) }),
          ...(input.recoveryBlocked === undefined
            ? {}
            : { recoveryBlocked: input.recoveryBlocked }),
          ...(input.childTurnsContinue === true ? { childTurnsContinue: true as const } : {}),
        },
      ],
      ingested: (event) =>
        event.type === "run.updated" &&
        event.threadId === turn.threadId &&
        event.payload.id === turn.runId &&
        event.payload.status === "failed",
    };
  }),
});

describe("Spec: Unattended Crash, Network & Hang Recovery (C4/C5)", () => {
  it.effect.each(PROVIDERS)(
    "[$label] crash before text with promptDropped resends the original prompt verbatim",
    (provider) => {
      const story = makeRecoveryStory(provider, "crash-prompt-dropped");
      const t1 = Thread.ref(`crash-dropped-${provider.label}`);
      return story(
        Story.runningTurn(t1, "analyze production logs"),

        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_killed_by_signal",
            message: "Process killed by SIGKILL before accepting prompt.",
            promptDropped: true,
          }),
        ),
        // Crash attempt 1 has 0ms backoff and resends the original prompt verbatim.
        Story.turnStarts(t1, "analyze production logs"),
        Story.emit(Provider.assistantMessage(t1, "Analysis complete.")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["failed", "completed"]),
        Story.projection(t1, (p) => {
          assert.equal(p.runs[1]?.restartContinuationOfRunId, p.runs[0]?.id);
        }),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] mid-text and mid-tool crashes resume with the crash continuation prompt",
    (provider) => {
      const story = makeRecoveryStory(provider, "crash-mid-turn");
      const midText = Thread.ref(`crash-mid-text-${provider.label}`);
      const midTool = Thread.ref(`crash-mid-tool-${provider.label}`);
      return story(
        // Mid-text crash via nonzero exit code.
        Story.runningTurn(midText, "refactor authentication"),
        Story.emit(Provider.assistantMessage(midText, "Halfway through auth refactor...")),
        Story.emit(
          turnFailed(midText, {
            class: "transport_error",
            code: "process_exited_nonzero",
            message: "Process exited with code 137.",
          }),
        ),
        Story.turnStarts(midText, /Continue where you left off\. Your last turn was cut short/),
        Story.emit(Provider.assistantMessage(midText, "Auth refactor finished.")),
        Story.emit(Provider.turnCompleted(midText)),
        Story.runs(midText, ["failed", "completed"]),

        // Mid-tool crash via unexpected stream EOF.
        Story.runningTurn(midTool, "run migration"),
        Story.emit(
          Provider.commandItem(midTool, {
            id: `cmd-migrate-${provider.label}`,
            command: "vp run db:migrate",
            status: "running",
          }),
        ),
        Story.emit(
          turnFailed(midTool, {
            class: "transport_error",
            code: "process_stream_ended",
            message: "Provider process stream ended unexpectedly.",
          }),
        ),
        Story.turnStarts(midTool, /Continue where you left off\. Your last turn was cut short/),
        Story.emit(Provider.turnCompleted(midTool)),
        Story.runs(midTool, ["failed", "completed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] repeated crashes without progress follow 0s/5s/15s backoff and exhaust at 3 retries",
    (provider) => {
      const story = makeRecoveryStory(provider, "crash-exhaust");
      const t1 = Thread.ref(`crash-exhaust-${provider.label}`);
      return story(
        Story.runningTurn(t1, "crash loop without progress"),

        // Attempt 1: 0s backoff -> immediate continuation.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_killed_by_signal",
            message: "SIGKILL #1",
          }),
        ),
        Story.turnStarts(t1, /Continue where you left off/),

        // Attempt 2: 5s backoff.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_exited_nonzero",
            message: "Exit 1 #2",
          }),
        ),
        Story.advance("4999 millis"),
        Story.runs(t1, ["failed", "failed"]),
        Story.advance("1 millis"),
        Story.turnStarts(t1, /Continue where you left off/),

        // Attempt 3: 15s backoff.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_stream_ended",
            message: "EOF #3",
          }),
        ),
        Story.advance("14999 millis"),
        Story.runs(t1, ["failed", "failed", "failed"]),
        Story.advance("1 millis"),
        Story.turnStarts(t1, /Continue where you left off/),

        // Attempt 4 without progress: budget exhausted, no further continuation.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_killed_by_signal",
            message: "SIGKILL #4",
          }),
        ),
        Story.advance("60 seconds"),
        Story.runs(t1, ["failed", "failed", "failed", "failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] crashes after assistant text or completed tool progress reset the consecutive crash budget",
    (provider) => {
      const story = makeRecoveryStory(provider, "crash-progress-reset");
      const t1 = Thread.ref(`crash-progress-${provider.label}`);
      return story(
        Story.runningTurn(t1, "multi-step job"),

        // Crash #1 (no progress) -> attempt 1 (0s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_killed_by_signal",
            message: "SIGKILL #1",
          }),
        ),
        Story.turnStarts(t1, /Continue where you left off/),

        // Run 2 emits assistant text before crashing -> resets budget back to attempt 1 (0s).
        Story.emit(Provider.assistantMessage(t1, "Completed step 1.")),
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_killed_by_signal",
            message: "SIGKILL #2 after text",
          }),
        ),
        Story.turnStarts(t1, /Continue where you left off/),

        // Run 3 completes a tool call before crashing -> resets budget back to attempt 1 (0s).
        Story.emit(
          Provider.commandItem(t1, {
            id: `tool-step-2-${provider.label}`,
            command: "vp run check",
            status: "completed",
          }),
        ),
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_exited_nonzero",
            message: "Exit 1 #3 after completed tool",
          }),
        ),
        Story.turnStarts(t1, /Continue where you left off/),

        // Run 4 makes no progress and crashes -> attempt 2 (5s backoff), proving budget had reset.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "process_killed_by_signal",
            message: "SIGKILL #4 without progress",
          }),
        ),
        Story.advance("5 seconds"),
        Story.turnStarts(t1, /Continue where you left off/),
        Story.emit(Provider.assistantMessage(t1, "All steps complete.")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["failed", "failed", "failed", "failed", "completed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] recovers a 30s network outage across scheduled backoff retries",
    (provider) => {
      const story = makeRecoveryStory(provider, "network-30s-cut");
      const t1 = Thread.ref(`network-30s-${provider.label}`);
      return story(
        Story.runningTurn(t1, "sync remote schema"),

        // Attempt 1: 5s +/-15% (4.25s..5.75s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Network unreachable.",
          }),
        ),
        Story.advance("4 seconds"),
        Story.runs(t1, ["failed"]),
        Story.advance("2 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        // Still cut at ~6s: attempt 2 uses 15s +/-15% (12.75s..17.25s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "STREAM_IDLE_TIMEOUT",
            message: "Stream idle timeout during outage.",
          }),
        ),
        Story.advance("12 seconds"),
        Story.runs(t1, ["failed", "failed"]),
        Story.advance("6 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        // Still cut at ~24s: attempt 3 uses 30s +/-15% (25.5s..34.5s), landing past the 30s cut.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Connection reset by peer.",
          }),
        ),
        Story.advance("35 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        Story.emit(Provider.assistantMessage(t1, "Schema synced.")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "failed", "failed", "completed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] exhausts cleanly after 5 run-level retries on a permanent network outage",
    (provider) => {
      const story = makeRecoveryStory(provider, "network-permanent-cut");
      const t1 = Thread.ref(`network-perm-${provider.label}`);
      return story(
        Story.runningTurn(t1, "permanent outage task"),

        // Attempt 1 (<= 5.75s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Outage #1",
          }),
        ),
        Story.advance("6 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        // Attempt 2 (<= 17.25s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Outage #2",
          }),
        ),
        Story.advance("18 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        // Attempt 3 (<= 34.5s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "STREAM_IDLE_TIMEOUT",
            message: "Outage #3",
          }),
        ),
        Story.advance("35 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        // Attempt 4 (<= 69s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Outage #4",
          }),
        ),
        Story.advance("70 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        // Attempt 5 (<= 138s).
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Outage #5",
          }),
        ),
        Story.advance("140 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),

        // Attempt 6: exhausted cleanly, no further run scheduled.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Outage #6",
          }),
        ),
        Story.advance("300 seconds"),
        Story.runs(t1, ["failed", "failed", "failed", "failed", "failed", "failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] deducts priorNetworkRetries from the shared 5-retry network budget without 5x5 multiplication",
    (provider) => {
      const story = makeRecoveryStory(provider, "network-prior-retries");
      const exhaustedInTurn = Thread.ref(`network-prior-5-${provider.label}`);
      const partialInTurn = Thread.ref(`network-prior-3-${provider.label}`);
      return story(
        // 5 in-turn network retries already spent -> run-level budget is immediately exhausted.
        Story.runningTurn(exhaustedInTurn, "already retried 5 times in-turn"),
        Story.emit(
          turnFailed(exhaustedInTurn, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Exhausted 5 in-turn network retries.",
            priorNetworkRetries: 5,
          }),
        ),
        Story.advance("300 seconds"),
        Story.runs(exhaustedInTurn, ["failed"]),

        // 3 in-turn retries spent -> only attempts 4 (60s +/-15%) and 5 (120s +/-15%) remain.
        Story.runningTurn(partialInTurn, "retried 3 times in-turn"),
        Story.emit(
          turnFailed(partialInTurn, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Dropped after 3 in-turn retries.",
            priorNetworkRetries: 3,
          }),
        ),
        Story.advance("50 seconds"),
        Story.runs(partialInTurn, ["failed"]),
        Story.advance("20 seconds"),
        Story.turnStarts(partialInTurn, /Continue where you left off.*network error/),

        // Run 2 fails -> attempt 5 (<= 138s).
        Story.emit(
          turnFailed(partialInTurn, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Dropped on attempt 4.",
          }),
        ),
        Story.advance("140 seconds"),
        Story.turnStarts(partialInTurn, /Continue where you left off.*network error/),

        // Run 3 fails -> attempt 6 > 5 -> exhausted cleanly.
        Story.emit(
          turnFailed(partialInTurn, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Dropped on attempt 5.",
          }),
        ),
        Story.advance("300 seconds"),
        Story.runs(partialInTurn, ["failed", "failed", "failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] hang recovery retries once after 5s backoff and exhausts on a second hang without progress",
    (provider) => {
      const story = makeRecoveryStory(provider, "hang-recovery");
      const t1 = Thread.ref(`hang-${provider.label}`);
      return story(
        Story.runningTurn(t1, "hung agent task"),

        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "provider_unresponsive",
            message: "Agent sent nothing for 15 minutes.",
          }),
        ),
        Story.advance("4999 millis"),
        Story.runs(t1, ["failed"]),
        Story.advance("1 millis"),
        Story.turnStarts(t1, /Continue where you left off\. The agent runtime stopped responding/),

        // Second hang without progress exhausts the 1-retry hang allowance.
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "provider_unresponsive",
            message: "Agent stopped responding again.",
          }),
        ),
        Story.advance("60 seconds"),
        Story.runs(t1, ["failed", "failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] Stop during recovery backoff cancels the pending continuation",
    (provider) => {
      const story = makeRecoveryStory(provider, "stop-during-backoff");
      const t1 = Thread.ref(`stop-backoff-${provider.label}`);
      return story(
        Story.runningTurn(t1, "stop me during backoff"),
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Network cut.",
          }),
        ),
        Story.advance("2 seconds"),
        Story.runs(t1, ["failed"]),

        Story.when(Thread.stop(t1)),
        Story.advance("30 seconds"),
        Story.runs(t1, ["failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] a new user message during recovery backoff supersedes the scheduled continuation",
    (provider) => {
      const story = makeRecoveryStory(provider, "supersede-during-backoff");
      const t1 = Thread.ref(`supersede-backoff-${provider.label}`);
      return story(
        Story.runningTurn(t1, "original request"),
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Network cut.",
          }),
        ),
        Story.advance("2 seconds"),
        Story.runs(t1, ["failed"]),

        Story.when(Thread.send(t1, "pivot to new task")),
        Story.turnStarts(t1, "pivot to new task"),
        Story.emit(Provider.assistantMessage(t1, "Pivoted.")),
        Story.emit(Provider.turnCompleted(t1)),

        // Passing the original backoff window never fires the superseded recovery.
        Story.advance("30 seconds"),
        Story.runs(t1, ["failed", "completed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] server restart during recovery backoff preserves the scheduled recovery cleanly",
    (provider) => {
      const story = makeRecoveryStory(provider, "restart-during-backoff");
      const t1 = Thread.ref(`restart-backoff-${provider.label}`);
      return story(
        Story.runningTurn(t1, "survive restart in backoff"),
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Network cut before restart.",
          }),
        ),
        Story.advance("2 seconds"),
        Story.runs(t1, ["failed"]),

        // Server restarts while the recovery effect is still waiting on availableAt.
        Story.reconcile("startup"),
        Story.runs(t1, ["failed"]),

        // Advancing past the remaining backoff fires the preserved continuation.
        Story.advance("4 seconds"),
        Story.turnStarts(t1, /Continue where you left off.*network error/),
        Story.emit(Provider.assistantMessage(t1, "Recovered after restart.")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] never auto-continues auth, quota/429, overloaded/529, or unknown-model failures",
    (provider) => {
      const story = makeRecoveryStory(provider, "non-recoverable-errors");
      const tAuth = Thread.ref(`no-recover-auth-${provider.label}`);
      const tQuota = Thread.ref(`no-recover-quota-${provider.label}`);
      const tOverloaded = Thread.ref(`no-recover-529-${provider.label}`);
      const tUnknownModel = Thread.ref(`no-recover-model-${provider.label}`);
      return story(
        Story.runningTurn(tAuth, "auth check"),
        Story.emit(
          turnFailed(tAuth, {
            class: "permission_error",
            code: "auth_required",
            retryable: false,
            message: "Sign in required.",
          }),
        ),

        Story.runningTurn(tQuota, "quota check"),
        Story.emit(
          turnFailed(tQuota, {
            class: "usage_limit",
            code: "429",
            retryable: true,
            message: "Quota exhausted.",
          }),
        ),

        Story.runningTurn(tOverloaded, "overload check"),
        Story.emit(
          turnFailed(tOverloaded, {
            class: "provider_error",
            code: "529",
            retryable: true,
            message: "Model overloaded.",
          }),
        ),

        Story.runningTurn(tUnknownModel, "unknown model check"),
        Story.emit(
          turnFailed(tUnknownModel, {
            class: "provider_error",
            code: "UNKNOWN_MODEL",
            retryable: false,
            message: "Unknown model key.",
          }),
        ),

        Story.advance("300 seconds"),
        Story.runs(tAuth, ["failed"]),
        Story.runs(tQuota, ["failed"]),
        Story.runs(tOverloaded, ["failed"]),
        Story.runs(tUnknownModel, ["failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] preserves queued follow-up ordering and delegated child wake across crash and network recovery",
    (provider) => {
      const story = makeRecoveryStory(provider, "queue-and-delegated-ordering");
      const queuedThread = Thread.ref(`queued-order-${provider.label}`);
      const parent = Thread.ref(`deleg-parent-${provider.label}`);
      const child = Thread.ref(`deleg-child-${provider.label}`);
      return story(
        // Part 1: queued follow-up stays held until network recovery finishes, then runs automatically.
        Story.runningTurn(queuedThread, "first task"),
        Story.when(Thread.queue(queuedThread, "queued follow-up")),
        Story.runs(queuedThread, ["running", "queued"]),

        Story.emit(
          turnFailed(queuedThread, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Network dropped mid-task.",
          }),
        ),
        Story.advance("2 seconds"),
        Story.runs(queuedThread, ["failed", "queued:held"]),

        // After backoff, the recovery continuation runs BEFORE the queued follow-up.
        Story.advance("4 seconds"),
        Story.turnStarts(queuedThread, /Continue where you left off.*network error/),
        Story.runs(queuedThread, ["failed", "queued:held", "running"]),
        Story.emit(Provider.assistantMessage(queuedThread, "First task recovered.")),
        Story.emit(Provider.turnCompleted(queuedThread)),

        // Once recovery succeeds, the held follow-up releases and runs next.
        Story.turnStarts(queuedThread, "queued follow-up"),
        Story.emit(Provider.assistantMessage(queuedThread, "Follow-up complete.")),
        Story.emit(Provider.turnCompleted(queuedThread)),
        Story.runs(queuedThread, ["failed", "completed", "completed"]),

        // Part 2: delegated child recovers from crash + network drop without prematurely waking parent.
        Story.runningTurn(parent, "delegate audit"),
        Story.when(
          Thread.delegate(parent, "audit modules", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /audit modules/),
        Story.emit(Provider.turnCompleted(parent)),

        // Child crashes -> immediate recovery; parent stays idle and is NOT woken with a failure.
        Story.emit(
          turnFailed(child, {
            class: "transport_error",
            code: "process_killed_by_signal",
            message: "Child killed by SIGKILL.",
          }),
        ),
        Story.turnStarts(child, /Continue where you left off\. Your last turn was cut short/),
        Story.runs(parent, ["completed"]),

        // Child then hits a network drop -> parent STILL waits through backoff.
        Story.emit(
          turnFailed(child, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Child network dropped.",
          }),
        ),
        Story.advance("2 seconds"),
        Story.runs(parent, ["completed"]),
        Story.runs(child, ["failed", "failed"]),

        Story.advance("4 seconds"),
        Story.turnStarts(child, /Continue where you left off.*network error/),
        Story.emit(Provider.assistantMessage(child, "AUDIT_CLEAN")),
        Story.emit(Provider.turnCompleted(child)),

        // Once the recovered child succeeds, parent wakes once with its final answer.
        Story.turnStarts(parent, /AUDIT_CLEAN/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["failed", "failed", "completed"]),
        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "completed");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] recoveryBlocked suppresses automatic continuation even on allowlisted transport failures",
    (provider) => {
      const story = makeRecoveryStory(provider, "recovery-blocked");
      const t1 = Thread.ref(`recovery-blocked-${provider.label}`);
      return story(
        Story.runningTurn(t1, "ambiguous prompt delivery"),
        Story.emit(
          turnFailed(t1, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Prompt delivery state unknown after transport drop.",
            recoveryBlocked: true,
          }),
        ),
        Story.advance("300 seconds"),
        Story.runs(t1, ["failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] checkpoint.rollback and thread.archive during backoff cancel recovery immediately without head-of-line blocking",
    (provider) => {
      const story = makeRecoveryStory(provider, "rollback-and-archive-during-backoff");
      const tRollback = Thread.ref(`rollback-backoff-${provider.label}`);
      const tArchive = Thread.ref(`archive-backoff-${provider.label}`);
      return story(
        // Part 1: checkpoint.rollback during network backoff executes immediately without waiting for backoff.
        Story.runningTurn(tRollback, "step 1"),
        Story.emit(Provider.assistantMessage(tRollback, "Step 1 complete.")),
        Story.emit(Provider.turnCompleted(tRollback)),

        Story.when(Thread.send(tRollback, "step 2")),
        Story.turnStarts(tRollback, "step 2"),
        Story.emit(
          turnFailed(tRollback, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Network dropped on step 2.",
          }),
        ),
        Story.runs(tRollback, ["completed", "failed"]),

        // Roll back immediately (0ms into backoff): must cancel pending continuation and call rollbackThread right away.
        Story.when(Thread.rollback(tRollback, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: tRollback }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(tRollback, ["completed", "rolled_back"]),
        Story.advance("300 seconds"),
        Story.runs(tRollback, ["completed", "rolled_back"]),

        // Part 2: thread.archive during network backoff detaches immediately without waiting for backoff.
        Story.runningTurn(tArchive, "archive during backoff"),
        Story.emit(
          turnFailed(tArchive, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Network dropped before archive.",
          }),
        ),
        Story.runs(tArchive, ["failed"]),

        Story.when(Thread.archive(tArchive)),
        Story.call(Provider.unloadThread, { threadId: tArchive }),
        Story.succeed(Provider.unloadThread),
        Story.projection(tArchive, (p) => {
          assert.isNotNull(p.thread.archivedAt);
        }),
        Story.advance("300 seconds"),
        Story.runs(tArchive, ["failed"]),
      );
    },
  );

  it.effect.each(PROVIDERS)(
    "[$label] stopping a delegated child during recovery backoff settles the parent task immediately",
    (provider) => {
      const story = makeRecoveryStory(provider, "stop-delegated-child-during-backoff");
      const parent = Thread.ref(`stop-deleg-parent-${provider.label}`);
      const child = Thread.ref(`stop-deleg-child-${provider.label}`);
      return story(
        Story.runningTurn(parent, "delegate investigation"),
        Story.when(
          Thread.delegate(parent, "investigate failure", { as: child, completionWake: "always" }),
        ),
        Story.turnStarts(child, /investigate failure/),
        Story.emit(Provider.turnCompleted(parent)),

        // Child hits a network drop and enters backoff; parent stays idle waiting for recovery.
        Story.emit(
          turnFailed(child, {
            class: "transport_error",
            code: "NETWORK_ERROR",
            message: "Child network dropped.",
          }),
        ),
        Story.advance("2 seconds"),
        Story.runs(child, ["failed"]),
        Story.runs(parent, ["completed"]),

        // Stopping the child during backoff cancels recovery and settles/wakes the parent task.
        Story.when(Thread.stop(child)),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.advance("60 seconds"),
        Story.runs(child, ["failed"]),
        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "failed");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
      );
    },
  );
});
