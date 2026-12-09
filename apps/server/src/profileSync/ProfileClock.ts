import {
  PROFILE_SYNC_CLOCK_SKEW_TOLERANCE_MS,
  type ProfileSyncClockState,
} from "@onicode/contracts";

export const DEFAULT_CLOCK_SKEW_TOLERANCE_MS = PROFILE_SYNC_CLOCK_SKEW_TOLERANCE_MS;
export const MIN_INDEPENDENT_CLOCK_SOURCES = 2;
export const MAX_HLC_COUNTER = 9999;

export interface HlcTimestamp {
  readonly hlcWall: number;
  readonly hlcCnt: number;
}

export type AuthenticatedClockSourceKind = "sigma_peer" | "tls_s3";

export interface AuthenticatedClockReport {
  readonly sourceId: string;
  readonly sourceKind: AuthenticatedClockSourceKind;
  readonly reportedRemoteWallMs: number;
  readonly observedLocalWallMs: number;
  readonly observedAtMs: number;
}

export interface ClockEvaluationInput {
  readonly localWallNowMs: number;
  readonly localHlcWallMs: number;
  readonly authenticatedReports: ReadonlyArray<AuthenticatedClockReport>;
  readonly futureClockOriginMemberIds: ReadonlyArray<string>;
  readonly toleranceMs?: number;
}

export type ClockSkewWarning = "clocks_disagree" | "clock_ahead" | "clock_behind" | null;

export interface ClockEvaluationResult {
  readonly clockState: ProfileSyncClockState;
  readonly measuredSkewMs: number | null;
  readonly aheadSources: ReadonlyArray<string>;
  readonly behindSources: ReadonlyArray<string>;
  readonly futureClockOrigins: ReadonlyArray<string>;
  readonly warning: ClockSkewWarning;
}

export interface ClockStateTracker {
  readonly recordReport: (report: AuthenticatedClockReport) => void;
  readonly removeSource: (sourceId: string) => void;
  readonly clearReports: () => void;
  readonly listReports: () => ReadonlyArray<AuthenticatedClockReport>;
  readonly evaluate: (input: {
    readonly localWallNowMs: number;
    readonly localHlcWallMs: number;
    readonly futureClockOriginMemberIds: ReadonlyArray<string>;
  }) => ClockEvaluationResult;
}

export function compareHlc(left: HlcTimestamp, right: HlcTimestamp): number {
  if (left.hlcWall !== right.hlcWall) {
    return left.hlcWall < right.hlcWall ? -1 : 1;
  }
  if (left.hlcCnt !== right.hlcCnt) {
    return left.hlcCnt < right.hlcCnt ? -1 : 1;
  }
  return 0;
}

export function isFutureClockEntry(
  entry: { readonly hlcWall: number },
  wallNowMs: number,
  toleranceMs: number = DEFAULT_CLOCK_SKEW_TOLERANCE_MS,
): boolean {
  return entry.hlcWall > wallNowMs + toleranceMs;
}

function normalizeHlc(hlcWall: number, hlcCnt: number): HlcTimestamp {
  if (hlcCnt <= MAX_HLC_COUNTER) {
    return { hlcWall, hlcCnt };
  }
  // Carry counter overflow into hlcWall so the 4-digit canonical format preserves numeric order.
  const carry = Math.floor(hlcCnt / (MAX_HLC_COUNTER + 1));
  return {
    hlcWall: hlcWall + carry,
    hlcCnt: hlcCnt % (MAX_HLC_COUNTER + 1),
  };
}

export function advanceHlcForWrite(input: {
  readonly localWall: number;
  readonly localCnt: number;
  readonly wallNowMs: number;
  readonly prevEntryHlc?: HlcTimestamp | null;
  readonly toleranceMs?: number;
}): HlcTimestamp {
  const toleranceMs = input.toleranceMs ?? DEFAULT_CLOCK_SKEW_TOLERANCE_MS;
  const usablePrev =
    input.prevEntryHlc !== undefined &&
    input.prevEntryHlc !== null &&
    !isFutureClockEntry(input.prevEntryHlc, input.wallNowMs, toleranceMs)
      ? input.prevEntryHlc
      : null;

  const nextWall =
    usablePrev !== null
      ? Math.max(input.wallNowMs, input.localWall, usablePrev.hlcWall)
      : Math.max(input.wallNowMs, input.localWall);

  let nextCnt = 0;
  if (nextWall === input.localWall && usablePrev !== null && nextWall === usablePrev.hlcWall) {
    nextCnt = Math.max(input.localCnt, usablePrev.hlcCnt) + 1;
  } else if (nextWall === input.localWall) {
    nextCnt = input.localCnt + 1;
  } else if (usablePrev !== null && nextWall === usablePrev.hlcWall) {
    nextCnt = usablePrev.hlcCnt + 1;
  }
  return normalizeHlc(nextWall, nextCnt);
}

export function observeRemoteHlc(input: {
  readonly localWall: number;
  readonly localCnt: number;
  readonly wallNowMs: number;
  readonly remoteHlc: HlcTimestamp;
  readonly toleranceMs?: number;
}): HlcTimestamp {
  const toleranceMs = input.toleranceMs ?? DEFAULT_CLOCK_SKEW_TOLERANCE_MS;
  if (isFutureClockEntry(input.remoteHlc, input.wallNowMs, toleranceMs)) {
    return { hlcWall: input.localWall, hlcCnt: input.localCnt };
  }
  const nextWall = Math.max(input.wallNowMs, input.localWall, input.remoteHlc.hlcWall);
  let nextCnt = 0;
  if (nextWall === input.localWall && nextWall === input.remoteHlc.hlcWall) {
    nextCnt = Math.max(input.localCnt, input.remoteHlc.hlcCnt) + 1;
  } else if (nextWall === input.localWall) {
    nextCnt = input.localCnt + 1;
  } else if (nextWall === input.remoteHlc.hlcWall) {
    nextCnt = input.remoteHlc.hlcCnt + 1;
  }
  return normalizeHlc(nextWall, nextCnt);
}

function medianOf(values: ReadonlyArray<number>): number {
  const sorted = [...values].sort((left, right) => left - right);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return Math.floor((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function latestReportPerSource(
  reports: ReadonlyArray<AuthenticatedClockReport>,
): ReadonlyArray<AuthenticatedClockReport> {
  const bySource = new Map<string, AuthenticatedClockReport>();
  for (const report of reports) {
    const existing = bySource.get(report.sourceId);
    if (existing === undefined || report.observedAtMs >= existing.observedAtMs) {
      bySource.set(report.sourceId, report);
    }
  }
  return [...bySource.values()].sort((left, right) =>
    left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0,
  );
}

export function evaluateClockState(input: ClockEvaluationInput): ClockEvaluationResult {
  const toleranceMs = input.toleranceMs ?? DEFAULT_CLOCK_SKEW_TOLERANCE_MS;
  const dedupedReports = latestReportPerSource(input.authenticatedReports);

  const aheadSources: Array<string> = [];
  const aheadSkews: Array<number> = [];
  const behindSources: Array<string> = [];

  for (const report of dedupedReports) {
    const skewMs = report.observedLocalWallMs - report.reportedRemoteWallMs;
    if (skewMs > toleranceMs) {
      aheadSources.push(report.sourceId);
      aheadSkews.push(skewMs);
    } else if (skewMs < -toleranceMs) {
      behindSources.push(report.sourceId);
    }
  }

  const futureClockOrigins = [...new Set(input.futureClockOriginMemberIds)].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );

  const ownBootSkewMs = input.localHlcWallMs - input.localWallNowMs;
  if (ownBootSkewMs > toleranceMs) {
    return {
      clockState: "ahead",
      measuredSkewMs: ownBootSkewMs,
      aheadSources,
      behindSources,
      futureClockOrigins,
      warning: "clock_ahead",
    };
  }

  if (aheadSources.length >= MIN_INDEPENDENT_CLOCK_SOURCES) {
    return {
      clockState: "ahead",
      measuredSkewMs: medianOf(aheadSkews),
      aheadSources,
      behindSources,
      futureClockOrigins,
      warning: "clock_ahead",
    };
  }

  if (
    futureClockOrigins.length >= MIN_INDEPENDENT_CLOCK_SOURCES ||
    behindSources.length >= MIN_INDEPENDENT_CLOCK_SOURCES
  ) {
    return {
      clockState: "behind_suspected",
      measuredSkewMs: null,
      aheadSources,
      behindSources,
      futureClockOrigins,
      warning: "clock_behind",
    };
  }

  if (aheadSources.length > 0 || behindSources.length > 0 || futureClockOrigins.length > 0) {
    return {
      clockState: "ok",
      measuredSkewMs: null,
      aheadSources,
      behindSources,
      futureClockOrigins,
      warning: "clocks_disagree",
    };
  }

  return {
    clockState: "ok",
    measuredSkewMs: null,
    aheadSources,
    behindSources,
    futureClockOrigins,
    warning: null,
  };
}

export function computeRepairedHlcWall(input: {
  readonly wallNowMs: number;
  readonly origHlcWall: number;
  readonly measuredSkewMs: number;
}): number {
  return Math.max(
    0,
    Math.min(input.wallNowMs, Math.floor(input.origHlcWall - input.measuredSkewMs)),
  );
}

export function createClockStateTracker(
  toleranceMs: number = DEFAULT_CLOCK_SKEW_TOLERANCE_MS,
): ClockStateTracker {
  const reports = new Map<string, AuthenticatedClockReport>();
  return {
    recordReport: (report) => {
      const existing = reports.get(report.sourceId);
      if (existing === undefined || report.observedAtMs >= existing.observedAtMs) {
        reports.set(report.sourceId, report);
      }
    },
    removeSource: (sourceId) => {
      reports.delete(sourceId);
    },
    clearReports: () => {
      reports.clear();
    },
    listReports: () => [...reports.values()],
    evaluate: (input) =>
      evaluateClockState({
        localWallNowMs: input.localWallNowMs,
        localHlcWallMs: input.localHlcWallMs,
        authenticatedReports: [...reports.values()],
        futureClockOriginMemberIds: input.futureClockOriginMemberIds,
        toleranceMs,
      }),
  };
}
