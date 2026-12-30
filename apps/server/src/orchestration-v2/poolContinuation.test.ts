import { RunId, ThreadId } from "@onicode/contracts/baseSchemas";
import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { ProviderPoolId } from "@onicode/contracts/providerPool";
import { describe, expect, it } from "vite-plus/test";

import type { PoolFailureSignalKind } from "../provider/poolFailureClassifier.ts";
import { poolContinuationCommand, settleRunRecovery } from "./poolContinuation.ts";
import type { ProjectionFailoverCandidate } from "./ProjectionStore.ts";

const selection = (id: string) => ({ instanceId: ProviderInstanceId.make(id), model: "opus" });
const summaryOf = (signal: PoolFailureSignalKind, moved: boolean) =>
  poolContinuationCommand({
    // Only what the notice is built from.
    candidate: {
      id: ThreadId.make("thread"),
      failedRun: { id: RunId.make("run"), providerInstanceId: ProviderInstanceId.make("au") },
      promptAnswered: true,
      message: null,
      requestMessage: null,
      worktreePath: null,
    } as unknown as ProjectionFailoverCandidate,
    plan: {
      type: "start",
      signal,
      modelSelection: selection(moved ? "main" : "au"),
      ...(moved
        ? {
            target: {
              targetInstanceId: ProviderInstanceId.make("main"),
              targetModelSelection: selection("main"),
              poolId: ProviderPoolId.make("pool"),
              reservationId: "slot",
              sameAccountResume: false,
              continuesNatively: true,
              currentName: "AU",
              targetName: "Main",
            },
          }
        : {}),
    },
    failedRunItems: [],
  }).notification?.summary;

describe("the notice an automatic continuation leaves in the thread", () => {
  it.each([
    ["crash", "Retried after the agent process stopped", "the agent process kept stopping"],
    [
      "network",
      "Retried after the connection to the provider dropped",
      "the connection kept dropping",
    ],
    ["hang", "Retried after the agent stopped responding", "the agent stopped responding"],
    ["provider_error", "Retried after a provider error", "provider error"],
    ["limit", "Retried after a rate limit", "rate limit"],
    ["quota", "Resumed after the usage limit reset", "usage limit reached"],
    ["auth", "Resumed after sign-in", "sign-in needed"],
    ["model_unavailable", "Resumed on an available model", "model not available"],
  ] as const)("names what happened for %s", (signal, retried, reason) => {
    expect(summaryOf(signal, false)).toBe(retried);
    expect(summaryOf(signal, true)).toBe(`Moved from AU to Main: ${reason}`);
  });
});

describe("settleRunRecovery", () => {
  const minute = 60_000;
  const wait = (reason: string, untilMs: number | null) =>
    ({ type: "wait", signal: "quota", reason, untilMs }) as const;

  it.each([
    ["a retry soon", wait("retry-delay", minute), 0, null],
    ["background work", wait("background-work", null), minute, null],
    [
      "background work for too long",
      wait("background-work", null),
      10 * minute,
      { waitingUntil: null },
    ],
    ["a pool that is back soon", wait("no-account-ready", 5 * minute), 0, null],
    ["a stop", { type: "stop", reason: "user-stopped" } as const, 0, { waitingUntil: null }],
    ["no known reset", wait("no-account-ready", null), 0, { waitingUntil: null }],
    [
      "a reset far away",
      wait("no-account-ready", 60 * minute),
      0,
      { waitingUntil: "1970-01-01T01:00:00.000Z" },
    ],
  ] as const)("settles %s", (_, plan, nowMs, expected) => {
    expect(settleRunRecovery(plan, 0, nowMs)).toEqual(expected);
  });
});
