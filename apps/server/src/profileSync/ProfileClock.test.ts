import { describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_CLOCK_SKEW_TOLERANCE_MS,
  MAX_HLC_COUNTER,
  advanceHlcForWrite,
  compareHlc,
  computeRepairedHlcWall,
  createClockStateTracker,
  evaluateClockState,
  isFutureClockEntry,
  observeRemoteHlc,
} from "./ProfileClock.ts";

const T0 = 1_760_000_000_000;
const MIN = 60 * 1000;

describe("ProfileClock", () => {
  it("classifies future_clock strictly above wallNow + 5 min tolerance", () => {
    expect(isFutureClockEntry({ hlcWall: T0 + DEFAULT_CLOCK_SKEW_TOLERANCE_MS }, T0)).toBe(false);
    expect(isFutureClockEntry({ hlcWall: T0 + DEFAULT_CLOCK_SKEW_TOLERANCE_MS + 1 }, T0)).toBe(
      true,
    );
    expect(compareHlc({ hlcWall: T0, hlcCnt: 1 }, { hlcWall: T0, hlcCnt: 2 })).toBe(-1);
    expect(compareHlc({ hlcWall: T0 + 1, hlcCnt: 0 }, { hlcWall: T0, hlcCnt: 9999 })).toBe(1);
  });

  it("advances HLC monotonically, carries 9999 overflow, and ignores future_clock prevEntryHlc", () => {
    const first = advanceHlcForWrite({
      localWall: T0 - 1000,
      localCnt: 5,
      wallNowMs: T0,
    });
    expect(first).toEqual({ hlcWall: T0, hlcCnt: 0 });

    const sameMs = advanceHlcForWrite({
      localWall: T0,
      localCnt: 0,
      wallNowMs: T0,
    });
    expect(sameMs).toEqual({ hlcWall: T0, hlcCnt: 1 });

    // Overflow past 9999 carries +1 into hlcWall so canonical 4-digit format stays ordered.
    const carried = advanceHlcForWrite({
      localWall: T0,
      localCnt: MAX_HLC_COUNTER,
      wallNowMs: T0,
    });
    expect(carried).toEqual({ hlcWall: T0 + 1, hlcCnt: 0 });

    // A future_clock entry (+1h) must never poison local HLC on a normal write.
    const unaffected = advanceHlcForWrite({
      localWall: T0,
      localCnt: 3,
      wallNowMs: T0,
      prevEntryHlc: { hlcWall: T0 + 60 * MIN, hlcCnt: 9 },
    });
    expect(unaffected).toEqual({ hlcWall: T0, hlcCnt: 4 });

    // Normal within-tolerance remote HLC advances local HLC; future_clock remote HLC does not.
    expect(
      observeRemoteHlc({
        localWall: T0,
        localCnt: 0,
        wallNowMs: T0,
        remoteHlc: { hlcWall: T0 + 2 * MIN, hlcCnt: 4 },
      }),
    ).toEqual({ hlcWall: T0 + 2 * MIN, hlcCnt: 5 });

    expect(
      observeRemoteHlc({
        localWall: T0,
        localCnt: 2,
        wallNowMs: T0,
        remoteHlc: { hlcWall: T0 + 30 * MIN, hlcCnt: 0 },
      }),
    ).toEqual({ hlcWall: T0, hlcCnt: 2 });
  });

  it("prevents a single behind-clock peer from freezing or forcing ahead state (B1)", () => {
    const singlePeerDisagreement = evaluateClockState({
      localWallNowMs: T0,
      localHlcWallMs: T0,
      authenticatedReports: [
        {
          sourceId: "peer-behind",
          sourceKind: "sigma_peer",
          reportedRemoteWallMs: T0 - 30 * MIN,
          observedLocalWallMs: T0,
          observedAtMs: T0,
        },
        // Duplicate reports from the same source must still count as 1 source.
        {
          sourceId: "peer-behind",
          sourceKind: "sigma_peer",
          reportedRemoteWallMs: T0 - 31 * MIN,
          observedLocalWallMs: T0 + 1000,
          observedAtMs: T0 + 1000,
        },
      ],
      futureClockOriginMemberIds: [],
    });

    expect(singlePeerDisagreement.clockState).toBe("ok");
    expect(singlePeerDisagreement.warning).toBe("clocks_disagree");
    expect(singlePeerDisagreement.measuredSkewMs).toBeNull();
    expect(singlePeerDisagreement.aheadSources).toEqual(["peer-behind"]);
  });

  it("enters ahead on own boot evidence or >=2 independent TLS/SIGMA-I sources", () => {
    const ownBoot = evaluateClockState({
      localWallNowMs: T0,
      localHlcWallMs: T0 + 20 * MIN,
      authenticatedReports: [],
      futureClockOriginMemberIds: [],
    });
    expect(ownBoot.clockState).toBe("ahead");
    expect(ownBoot.measuredSkewMs).toBe(20 * MIN);
    expect(ownBoot.warning).toBe("clock_ahead");

    const tracker = createClockStateTracker();
    tracker.recordReport({
      sourceId: "peer-a",
      sourceKind: "sigma_peer",
      reportedRemoteWallMs: T0 - 60 * MIN,
      observedLocalWallMs: T0,
      observedAtMs: T0,
    });
    expect(
      tracker.evaluate({
        localWallNowMs: T0,
        localHlcWallMs: T0,
        futureClockOriginMemberIds: [],
      }).clockState,
    ).toBe("ok");

    tracker.recordReport({
      sourceId: "s3-relay",
      sourceKind: "tls_s3",
      reportedRemoteWallMs: T0 - 62 * MIN,
      observedLocalWallMs: T0,
      observedAtMs: T0 + 100,
    });
    const twoSources = tracker.evaluate({
      localWallNowMs: T0,
      localHlcWallMs: T0,
      futureClockOriginMemberIds: [],
    });
    expect(twoSources.clockState).toBe("ahead");
    expect(twoSources.measuredSkewMs).toBe(61 * MIN);
    expect(twoSources.warning).toBe("clock_ahead");

    tracker.removeSource("s3-relay");
    expect(
      tracker.evaluate({
        localWallNowMs: T0,
        localHlcWallMs: T0,
        futureClockOriginMemberIds: [],
      }).clockState,
    ).toBe("ok");
  });

  it("enters behind_suspected when holding future_clock entries from >=2 distinct active origins", () => {
    const oneOrigin = evaluateClockState({
      localWallNowMs: T0,
      localHlcWallMs: T0,
      authenticatedReports: [],
      futureClockOriginMemberIds: ["member-a", "member-a"],
    });
    expect(oneOrigin.clockState).toBe("ok");
    expect(oneOrigin.warning).toBe("clocks_disagree");

    const twoOrigins = evaluateClockState({
      localWallNowMs: T0,
      localHlcWallMs: T0,
      authenticatedReports: [],
      futureClockOriginMemberIds: ["member-a", "member-b"],
    });
    expect(twoOrigins.clockState).toBe("behind_suspected");
    expect(twoOrigins.warning).toBe("clock_behind");
  });

  it("computes safe repaired HLC wall clamped to min(wallNow, orig - skew)", () => {
    expect(
      computeRepairedHlcWall({
        wallNowMs: T0,
        origHlcWall: T0 + 50 * MIN,
        measuredSkewMs: 60 * MIN,
      }),
    ).toBe(T0 - 10 * MIN);

    expect(
      computeRepairedHlcWall({
        wallNowMs: T0,
        origHlcWall: T0 + 70 * MIN,
        measuredSkewMs: 60 * MIN,
      }),
    ).toBe(T0);

    expect(
      computeRepairedHlcWall({
        wallNowMs: T0,
        origHlcWall: 1000,
        measuredSkewMs: 5000,
      }),
    ).toBe(0);
  });
});
