import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProfileId, ProfileMemberId } from "@onicode/contracts";

import {
  computeBlindPipeFailureBackoffMs,
  evaluatePostClosePipeExchange,
  serializeSyncTransportNodes,
  shouldOpenBlindPipe,
  type BlindPipePairState,
  type ConnectedSyncNode,
} from "./profileSyncTransportCoordinator";

describe("profileSyncTransportCoordinator blind pipe scheduling", () => {
  const pairKey = "env-a\0env-b";

  it("opens on first sight, respects 15s cooldown, triggers on feedSeq/reconnect, and sweeps after 15m+", () => {
    // First sight -> open immediately.
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: undefined,
        feedSeqA: 10,
        feedSeqB: 10,
        genA: 1,
        genB: 1,
        nowMs: 1_000,
      }),
    ).toBe(true);

    const syncedState: BlindPipePairState = {
      lastSyncedAt: 1_000,
      lastSyncedFeedSeqA: 10,
      lastSyncedFeedSeqB: 10,
      lastSyncedGenA: 1,
      lastSyncedGenB: 1,
      consecutiveFailures: 0,
      nextRetryAt: 16_000,
    };

    // During 15s cooldown -> do NOT open even if feedSeq advanced.
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: syncedState,
        feedSeqA: 11,
        feedSeqB: 10,
        genA: 1,
        genB: 1,
        nowMs: 10_000,
      }),
    ).toBe(false);

    // After cooldown with unchanged feedSeq & generation -> stay idle!
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: syncedState,
        feedSeqA: 10,
        feedSeqB: 10,
        genA: 1,
        genB: 1,
        nowMs: 60_000,
      }),
    ).toBe(false);

    // After cooldown when feedSeq advances on either peer -> open immediately!
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: syncedState,
        feedSeqA: 10,
        feedSeqB: 11,
        genA: 1,
        genB: 1,
        nowMs: 20_000,
      }),
    ).toBe(true);

    // After cooldown when connection generation bumps (reconnect) -> open!
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: syncedState,
        feedSeqA: 10,
        feedSeqB: 10,
        genA: 2,
        genB: 1,
        nowMs: 20_000,
      }),
    ).toBe(true);

    // Anti-entropy sweep after 16 minutes (15m + max 60s jitter) -> open!
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: syncedState,
        feedSeqA: 10,
        feedSeqB: 10,
        genA: 1,
        genB: 1,
        nowMs: 1_000 + 16 * 60_000,
      }),
    ).toBe(true);

    // Legacy peer without `feedSeq` (null) falls back to 60s periodic sweep rather than 15m.
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: { ...syncedState, lastSyncedFeedSeqB: null },
        feedSeqA: 10,
        feedSeqB: null,
        genA: 1,
        genB: 1,
        nowMs: 1_000 + 30_000,
      }),
    ).toBe(false);
    expect(
      shouldOpenBlindPipe({
        pairKey,
        state: { ...syncedState, lastSyncedFeedSeqB: null },
        feedSeqA: 10,
        feedSeqB: null,
        genA: 1,
        genB: 1,
        nowMs: 1_000 + 60_000,
      }),
    ).toBe(true);
  });

  it("backs off exponentially on consecutive pipe failures up to 5 minutes", () => {
    expect(computeBlindPipeFailureBackoffMs(1)).toBe(15_000);
    expect(computeBlindPipeFailureBackoffMs(2)).toBe(30_000);
    expect(computeBlindPipeFailureBackoffMs(3)).toBe(60_000);
    expect(computeBlindPipeFailureBackoffMs(4)).toBe(120_000);
    expect(computeBlindPipeFailureBackoffMs(5)).toBe(240_000);
    expect(computeBlindPipeFailureBackoffMs(6)).toBe(300_000);
    expect(computeBlindPipeFailureBackoffMs(10)).toBe(300_000);
  });

  it("produces identical structural signatures for equivalent node arrays", () => {
    const makeNode = (disconnected: ReadonlyArray<string>): ConnectedSyncNode => ({
      environmentId: EnvironmentId.make("env-1"),
      profileId: ProfileId.make("prof-1"),
      memberId: ProfileMemberId.make("mem-1"),
      isPrimaryLocal: true,
      isSshTunnel: false,
      loopbackHttpUrl: null,
      offersPipe: true,
      feedSeq: 42,
      generation: 3,
      isRefreshing: false,
      disconnectedPeerMemberIds: new Set(disconnected.map((id) => ProfileMemberId.make(id))),
      peerLastSyncedAt: new Map(),
    });

    expect(serializeSyncTransportNodes([makeNode(["m-b", "m-a"])])).toBe(
      serializeSyncTransportNodes([makeNode(["m-a", "m-b"])]),
    );
  });

  it("does not treat a local feedSeq advance as exchange completion and escalates backoff across repeated incomplete exchanges", () => {
    const firstAttempt = evaluatePostClosePipeExchange({
      existing: {
        lastSyncedAt: 10_000,
        lastSyncedFeedSeqA: 5,
        lastSyncedFeedSeqB: 5,
        lastSyncedGenA: 1,
        lastSyncedGenB: 1,
        consecutiveFailures: 0,
        nextRetryAt: 25_000,
      },
      prevLastSyncedAtA: "2026-12-15T10:00:00.000Z",
      prevLastSyncedAtB: "2026-12-15T10:00:00.000Z",
      curLastSyncedAtA: "2026-12-15T10:00:00.000Z",
      curLastSyncedAtB: "2026-12-15T10:00:00.000Z",
      prevFeedSeqA: 5,
      prevFeedSeqB: 5,
      // Local ledger write advanced A's feedSeq while the pipe failed.
      curFeedSeqA: 6,
      curFeedSeqB: 5,
      nowMs: 11_000,
    });
    expect(firstAttempt.consecutiveFailures).toBe(1);
    expect(firstAttempt.lastSyncedFeedSeqA).toBe(5);
    expect(firstAttempt.nextRetryAt).toBe(11_000 + computeBlindPipeFailureBackoffMs(1));

    // A second incomplete exchange preserves prior failure count across connect and doubles backoff.
    const secondAttempt = evaluatePostClosePipeExchange({
      existing: firstAttempt,
      prevLastSyncedAtA: "2026-12-15T10:00:00.000Z",
      prevLastSyncedAtB: "2026-12-15T10:00:00.000Z",
      curLastSyncedAtA: "2026-12-15T10:00:00.000Z",
      curLastSyncedAtB: "2026-12-15T10:00:00.000Z",
      prevFeedSeqA: 6,
      prevFeedSeqB: 5,
      curFeedSeqA: 6,
      curFeedSeqB: 5,
      nowMs: 30_000,
    });
    expect(secondAttempt.consecutiveFailures).toBe(2);
    expect(secondAttempt.nextRetryAt).toBe(30_000 + computeBlindPipeFailureBackoffMs(2));

    // Once either server records a peer sync timestamp, failure count resets and settled seqs are captured.
    const confirmed = evaluatePostClosePipeExchange({
      existing: secondAttempt,
      prevLastSyncedAtA: "2026-12-15T10:00:00.000Z",
      prevLastSyncedAtB: "2026-12-15T10:00:00.000Z",
      curLastSyncedAtA: "2026-12-15T10:01:05.000Z",
      curLastSyncedAtB: "2026-12-15T10:00:00.000Z",
      prevFeedSeqA: 6,
      prevFeedSeqB: 5,
      curFeedSeqA: 6,
      curFeedSeqB: 6,
      nowMs: 65_000,
    });
    expect(confirmed.consecutiveFailures).toBe(0);
    expect(confirmed.lastSyncedFeedSeqA).toBe(6);
    expect(confirmed.lastSyncedFeedSeqB).toBe(6);
  });
});
