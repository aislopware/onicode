import {
  type ProviderDriverKind,
  type ProviderPoolHealthMarkKind,
  type ProviderPoolHealthMarkSummary,
  type ProviderPoolMemberHealthState,
  type ServerProviderUsageWindow,
  type ThreadId,
  TrimmedNonEmptyString,
} from "@onicode/contracts";
import type { PoolHealthMemberView } from "@onicode/shared/providerPools";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

const MINUTE_MS = 60_000;
const BURST_COALESCE_MS = 2_000;
const AIMD_BACKOFF_MS = 2 * MINUTE_MS;
const THROTTLE_STRIKE_WINDOW_MS = 10 * MINUTE_MS;
const QUOTA_SOFT_DURATION_MS = 15 * MINUTE_MS;
const CIRCUIT_WINDOW_MS = 2 * MINUTE_MS;
const CIRCUIT_OPEN_MS = 2 * MINUTE_MS;
const CIRCUIT_STRIKE_THRESHOLD = 3;
const DRIVER_OUTAGE_WINDOW_MS = 60_000;
const SPAWN_CRASH_OPEN_MS = 5 * MINUTE_MS;
const SPAWN_CRASH_THRESHOLD = 2;
const CANARY_BACKOFF_MIN_MS = MINUTE_MS;
const CANARY_BACKOFF_MAX_MS = 15 * MINUTE_MS;
const REFUTATION_CLEAN_USED_PCT = 90;
const REFUTATION_EXHAUSTED_USED_PCT = 98;

export type PoolFailureSignalKind =
  | "quota_hard"
  | "throttle"
  | "unknown_limit"
  | "auth_broken"
  | "provider_5xx"
  | "spawn_crash"
  | "model_unavailable";

export interface PoolHealthMarkRecord {
  readonly identityKey: string;
  readonly scope: string;
  readonly state: ProviderPoolMemberHealthState;
  readonly kind: ProviderPoolHealthMarkKind;
  readonly markedAtMs: number;
  readonly untilMs: number | null;
  readonly strikes: number;
  readonly epoch: number;
  readonly lastProbeStartedAtMs: number | null;
  readonly updatedAtMs: number;
}

interface InFlightCanary {
  readonly token: string;
  readonly startedAtMs: number;
}

interface AimdLimit {
  readonly maxConcurrentRuns: number;
  readonly untilMs: number;
}

interface Driver5xxEvent {
  readonly identityKey: string;
  readonly atMs: number;
}

export interface RecordPoolFailureResult {
  readonly mark: PoolHealthMarkRecord;
  readonly driverWideOutage: boolean;
  readonly shouldFailover: boolean;
  readonly requestImmediateProbe: boolean;
}

export interface PoolHealthTrackerShape {
  /** Snapshot view for `rankPoolMembers` scoped to a specific model meter family. */
  readonly getHealthViewForScope: (input: {
    readonly scope: string;
    readonly driver: ProviderDriverKind;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<ReadonlyMap<string, PoolHealthMemberView>>;

  /** Read-only summaries projected onto `ServerProvider.poolHealth` for a single identity. */
  readonly getSummariesForIdentity: (
    identityKey: string,
    nowMs?: number,
  ) => Effect.Effect<ReadonlyArray<ProviderPoolHealthMarkSummary>>;

  /** Current persisted epoch for `(identityKey, scope)`. */
  readonly getEpoch: (identityKey: string, scope: string) => Effect.Effect<number>;

  /** Atomically records a quota, throttle, auth, 5xx, crash, or model-404 signal. */
  readonly recordFailure: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly driver: ProviderDriverKind;
    readonly kind: PoolFailureSignalKind;
    readonly resetAtMs?: number | null | undefined;
    readonly activeRuns?: number | undefined;
    readonly model?: string | undefined;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<RecordPoolFailureResult>;

  /**
   * Time-ordered usage observation (fixes Strangers-Burn refutation trap):
   * a probe can only refute or clear a mark when `probeStartedAtMs > mark.markedAtMs`.
   */
  readonly recordUsageObservation: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly probeStartedAtMs: number;
    readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<boolean>;

  /** Transitions a `closed` mark to `unproven` (1-canary gate) when reset+jitter arrives. */
  readonly transitionToUnproven: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<boolean>;

  /** Atomically claims the single canary slot for an `unproven` `(identityKey, scope)`. */
  readonly tryClaimCanary: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token: string;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<boolean>;

  /**
   * Releases the canary slot on FIRST model output (not end of run!), flipping `unproven -> open`
   * and incrementing the persisted `epoch` so all traffic immediately reclaims the account.
   */
  readonly recordFirstOutput: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token?: string | undefined;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<boolean>;

  /** Returns a failed canary back to `closed` with exponential backoff `1m, 2m, 4m..15m`. */
  readonly failCanary: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token: string;
    readonly resetAtMs?: number | null | undefined;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<void>;

  /** Clears `auth_broken` and model-unavailable marks after re-authentication or catalog refresh. */
  readonly clearAuthBroken: (identityKey: string) => Effect.Effect<void>;
  readonly clearUnavailableModels: (identityKey: string) => Effect.Effect<void>;

  /** Checks whether `threadId` already performed a voluntary move in `epochKey`. */
  readonly hasThreadMovedInEpoch: (threadId: ThreadId, epochKey: string) => Effect.Effect<boolean>;
  readonly recordThreadVoluntaryMove: (
    threadId: ThreadId,
    epochKey: string,
    nowMs?: number,
  ) => Effect.Effect<void>;

  /** Returns all currently closed/unproven marks (used by the Reset-Boundary Sniper). */
  readonly listActiveMarks: () => Effect.Effect<ReadonlyArray<PoolHealthMarkRecord>>;

  /** Stream emitting whenever any mark transitions state (wakes Sniper + RecoveryWorker). */
  readonly streamChanges: Stream.Stream<void>;
}

export class PoolHealthTracker extends Context.Service<PoolHealthTracker, PoolHealthTrackerShape>()(
  "onicode/provider/PoolHealthTracker",
) {}

function markKey(identityKey: string, scope: string): string {
  return `${identityKey}\u0000${scope}`;
}

function isDriverWideOutage(events: ReadonlyArray<Driver5xxEvent>, nowMs: number): boolean {
  const distinct = new Set<string>();
  for (const event of events) {
    if (nowMs - event.atMs <= DRIVER_OUTAGE_WINDOW_MS) {
      distinct.add(event.identityKey);
    }
  }
  return distinct.size >= 2;
}

const makePoolHealthTracker = Effect.gen(function* () {
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const changePubSub = yield* PubSub.sliding<void>(64);

  const marksRef = yield* Ref.make<ReadonlyMap<string, PoolHealthMarkRecord>>(new Map());
  const canariesRef = yield* Ref.make<ReadonlyMap<string, InFlightCanary>>(new Map());
  const aimdRef = yield* Ref.make<ReadonlyMap<string, AimdLimit>>(new Map());
  const unavailableModelsRef = yield* Ref.make<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
  const driver5xxRef = yield* Ref.make<
    ReadonlyMap<ProviderDriverKind, ReadonlyArray<Driver5xxEvent>>
  >(new Map());
  const threadEpochRef = yield* Ref.make<ReadonlyMap<ThreadId, string>>(new Map());

  // Rehydrate persisted marks and thread voluntary-epoch state from SQLite on boot.
  if (Option.isSome(sqlOption)) {
    const sql = sqlOption.value;
    const loadedMarks = yield* sql<{
      readonly identity_key: string;
      readonly scope: string;
      readonly state: string;
      readonly kind: string;
      readonly marked_at_ms: number;
      readonly until_ms: number | null;
      readonly strikes: number;
      readonly epoch: number;
      readonly last_probe_started_at_ms: number | null;
      readonly updated_at_ms: number;
    }>`
      SELECT identity_key, scope, state, kind, marked_at_ms, until_ms, strikes, epoch,
             last_probe_started_at_ms, updated_at_ms
      FROM provider_pool_health_marks
    `.pipe(Effect.orElseSucceed(() => []));

    const hydratedMarks = new Map<string, PoolHealthMarkRecord>();
    for (const row of loadedMarks) {
      const state =
        row.state === "closed" || row.state === "unproven" || row.state === "open"
          ? row.state
          : "open";
      const kind = (
        row.kind === "quota_hard" ||
        row.kind === "quota_soft" ||
        row.kind === "throttle" ||
        row.kind === "auth_broken" ||
        row.kind === "circuit_open" ||
        row.kind === "spawn_crash" ||
        row.kind === "model_unavailable"
          ? row.kind
          : "quota_hard"
      ) satisfies ProviderPoolHealthMarkKind;
      hydratedMarks.set(markKey(row.identity_key, row.scope), {
        identityKey: row.identity_key,
        scope: row.scope,
        state,
        kind,
        markedAtMs: row.marked_at_ms,
        untilMs: row.until_ms,
        strikes: row.strikes,
        epoch: row.epoch,
        lastProbeStartedAtMs: row.last_probe_started_at_ms,
        updatedAtMs: row.updated_at_ms,
      });
    }
    yield* Ref.set(marksRef, hydratedMarks);

    const loadedThreads = yield* sql<{
      readonly thread_id: string;
      readonly last_voluntary_epoch_key: string | null;
    }>`
      SELECT thread_id, last_voluntary_epoch_key
      FROM provider_pool_thread_state
      WHERE last_voluntary_epoch_key IS NOT NULL
    `.pipe(Effect.orElseSucceed(() => []));
    const hydratedThreads = new Map<ThreadId, string>();
    for (const row of loadedThreads) {
      if (row.last_voluntary_epoch_key) {
        hydratedThreads.set(row.thread_id as ThreadId, row.last_voluntary_epoch_key);
      }
    }
    yield* Ref.set(threadEpochRef, hydratedThreads);
  }

  const persistMark = (record: PoolHealthMarkRecord) =>
    Option.isNone(sqlOption)
      ? Effect.void
      : sqlOption.value`
          INSERT INTO provider_pool_health_marks (
            identity_key, scope, state, kind, marked_at_ms, until_ms,
            strikes, epoch, last_probe_started_at_ms, updated_at_ms
          ) VALUES (
            ${record.identityKey}, ${record.scope}, ${record.state}, ${record.kind},
            ${record.markedAtMs}, ${record.untilMs}, ${record.strikes}, ${record.epoch},
            ${record.lastProbeStartedAtMs}, ${record.updatedAtMs}
          )
          ON CONFLICT(identity_key, scope) DO UPDATE SET
            state = excluded.state,
            kind = excluded.kind,
            marked_at_ms = excluded.marked_at_ms,
            until_ms = excluded.until_ms,
            strikes = excluded.strikes,
            epoch = excluded.epoch,
            last_probe_started_at_ms = excluded.last_probe_started_at_ms,
            updated_at_ms = excluded.updated_at_ms
        `.pipe(Effect.asVoid, Effect.ignore);

  const notifyChange = () => PubSub.publish(changePubSub, undefined).pipe(Effect.asVoid);

  const getHealthViewForScope: PoolHealthTrackerShape["getHealthViewForScope"] = Effect.fn(
    "PoolHealthTracker.getHealthViewForScope",
  )(function* ({ scope, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const [marks, canaries, aimd, unavailableModels] = yield* Effect.all([
      Ref.get(marksRef),
      Ref.get(canariesRef),
      Ref.get(aimdRef),
      Ref.get(unavailableModelsRef),
    ]);

    const identities = new Set<string>();
    for (const record of marks.values()) identities.add(record.identityKey);
    for (const key of aimd.keys()) identities.add(key.split("\u0000")[0]!);
    for (const identity of unavailableModels.keys()) identities.add(identity);

    const view = new Map<string, PoolHealthMemberView>();
    for (const identityKey of identities) {
      const scoped = marks.get(markKey(identityKey, scope));
      const globalMark = marks.get(markKey(identityKey, "*"));
      const authBroken = globalMark?.kind === "auth_broken" && globalMark.state === "closed";
      const circuitOpen =
        (globalMark?.kind === "circuit_open" || globalMark?.kind === "spawn_crash") &&
        globalMark.state === "closed" &&
        (globalMark.untilMs === null || globalMark.untilMs > nowMs);

      let effectiveState: ProviderPoolMemberHealthState = "open";
      let kind: ProviderPoolHealthMarkKind | undefined = scoped?.kind;
      let untilMs: number | null | undefined = scoped?.untilMs;
      const epoch = scoped?.epoch ?? 0;

      if (scoped !== undefined) {
        if (scoped.state === "closed") {
          // Time-bounded non-quota/soft marks reopen cleanly once expired; quota_hard waits for
          // reset sniper (transitionToUnproven) or fresher probe rollover.
          if (scoped.kind !== "quota_hard" && scoped.untilMs !== null && scoped.untilMs <= nowMs) {
            effectiveState = "open";
          } else {
            effectiveState = "closed";
          }
        } else if (scoped.state === "unproven") {
          effectiveState = "unproven";
        }
      }

      if (authBroken) {
        effectiveState = "closed";
        kind = "auth_broken";
        untilMs = null;
      } else if (circuitOpen) {
        effectiveState = "closed";
        kind = globalMark.kind;
        untilMs = globalMark.untilMs;
      }

      const canary = canaries.get(markKey(identityKey, scope));
      const aimdEntry = aimd.get(markKey(identityKey, scope));
      const effectiveMaxConcurrentRuns =
        aimdEntry !== undefined && aimdEntry.untilMs > nowMs
          ? aimdEntry.maxConcurrentRuns
          : undefined;
      const missingModels = unavailableModels.get(identityKey);

      view.set(identityKey, {
        state: effectiveState,
        ...(kind === undefined ? {} : { kind }),
        ...(untilMs === undefined ? {} : { untilMs }),
        epoch,
        ...(canary !== undefined ? { canaryInFlight: true } : {}),
        ...(effectiveMaxConcurrentRuns === undefined ? {} : { effectiveMaxConcurrentRuns }),
        ...(authBroken ? { authBroken: true } : {}),
        ...(circuitOpen ? { circuitOpen: true } : {}),
        ...(missingModels && missingModels.size > 0 ? { unavailableModels: missingModels } : {}),
      });
    }

    return view;
  });

  const getSummariesForIdentity: PoolHealthTrackerShape["getSummariesForIdentity"] = Effect.fn(
    "PoolHealthTracker.getSummariesForIdentity",
  )(function* (identityKey, providedNow) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const [marks, canaries] = yield* Effect.all([Ref.get(marksRef), Ref.get(canariesRef)]);
    const summaries: Array<ProviderPoolHealthMarkSummary> = [];
    for (const record of marks.values()) {
      if (record.identityKey !== identityKey) continue;
      if (record.state === "open") continue;
      if (
        record.state === "closed" &&
        record.kind !== "quota_hard" &&
        record.kind !== "auth_broken" &&
        record.untilMs !== null &&
        record.untilMs <= nowMs
      ) {
        continue;
      }
      const canaryInFlight = canaries.has(markKey(record.identityKey, record.scope));
      summaries.push({
        scope: TrimmedNonEmptyString.make(record.scope),
        state: record.state,
        kind: record.kind,
        ...(record.untilMs !== null
          ? { until: DateTime.formatIso(DateTime.makeUnsafe(record.untilMs)) }
          : {}),
        strikes: record.strikes,
        epoch: record.epoch,
        ...(canaryInFlight ? { canaryInFlight: true } : {}),
      });
    }
    return summaries;
  });

  const getEpoch: PoolHealthTrackerShape["getEpoch"] = (identityKey, scope) =>
    Ref.get(marksRef).pipe(
      Effect.map((marks) => marks.get(markKey(identityKey, scope))?.epoch ?? 0),
    );

  const recordFailure: PoolHealthTrackerShape["recordFailure"] = Effect.fn(
    "PoolHealthTracker.recordFailure",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);

    if (input.kind === "model_unavailable" && input.model) {
      yield* Ref.update(unavailableModelsRef, (current) => {
        const next = new Map(current);
        const existing = new Set(next.get(input.identityKey) ?? []);
        existing.add(input.model!);
        next.set(input.identityKey, existing);
        return next;
      });
      const mark: PoolHealthMarkRecord = {
        identityKey: input.identityKey,
        scope: input.scope,
        state: "open",
        kind: "model_unavailable",
        markedAtMs: nowMs,
        untilMs: null,
        strikes: 1,
        epoch: yield* getEpoch(input.identityKey, input.scope),
        lastProbeStartedAtMs: null,
        updatedAtMs: nowMs,
      };
      yield* notifyChange();
      return {
        mark,
        driverWideOutage: false,
        shouldFailover: true,
        requestImmediateProbe: false,
      };
    }

    if (input.kind === "auth_broken") {
      const key = markKey(input.identityKey, "*");
      const mark = yield* Ref.modify(marksRef, (current) => {
        const prev = current.get(key);
        const nextRecord: PoolHealthMarkRecord = {
          identityKey: input.identityKey,
          scope: "*",
          state: "closed",
          kind: "auth_broken",
          markedAtMs: nowMs,
          untilMs: null,
          strikes: (prev?.strikes ?? 0) + 1,
          epoch: prev?.epoch ?? 0,
          lastProbeStartedAtMs: prev?.lastProbeStartedAtMs ?? null,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(key, nextRecord);
        return [nextRecord, next] as const;
      });
      yield* persistMark(mark);
      yield* notifyChange();
      return {
        mark,
        driverWideOutage: false,
        shouldFailover: true,
        requestImmediateProbe: false,
      };
    }

    if (input.kind === "provider_5xx" || input.kind === "spawn_crash") {
      let driverWideOutage = false;
      if (input.kind === "provider_5xx") {
        driverWideOutage = yield* Ref.modify(driver5xxRef, (current) => {
          const prev = (current.get(input.driver) ?? []).filter(
            (event) => nowMs - event.atMs <= DRIVER_OUTAGE_WINDOW_MS,
          );
          const updated = [...prev, { identityKey: input.identityKey, atMs: nowMs }];
          const next = new Map(current);
          next.set(input.driver, updated);
          return [isDriverWideOutage(updated, nowMs), next] as const;
        });
      }

      const key = markKey(input.identityKey, "*");
      const threshold =
        input.kind === "spawn_crash" ? SPAWN_CRASH_THRESHOLD : CIRCUIT_STRIKE_THRESHOLD;
      const openMs = input.kind === "spawn_crash" ? SPAWN_CRASH_OPEN_MS : CIRCUIT_OPEN_MS;
      const markKind: ProviderPoolHealthMarkKind =
        input.kind === "spawn_crash" ? "spawn_crash" : "circuit_open";

      const mark = yield* Ref.modify(marksRef, (current) => {
        const prev = current.get(key);
        const inWindow =
          prev !== undefined &&
          prev.kind === markKind &&
          nowMs - prev.markedAtMs <= CIRCUIT_WINDOW_MS;
        const burstCoalesced =
          prev !== undefined &&
          prev.kind === markKind &&
          nowMs - prev.updatedAtMs <= BURST_COALESCE_MS;
        const strikes = burstCoalesced ? prev.strikes : inWindow ? prev.strikes + 1 : 1;
        const openCircuit = !driverWideOutage && strikes >= threshold;
        const nextRecord: PoolHealthMarkRecord = {
          identityKey: input.identityKey,
          scope: "*",
          state: openCircuit ? "closed" : "open",
          kind: markKind,
          markedAtMs: inWindow ? prev.markedAtMs : nowMs,
          untilMs: openCircuit ? nowMs + openMs : null,
          strikes,
          epoch: prev?.epoch ?? 0,
          lastProbeStartedAtMs: prev?.lastProbeStartedAtMs ?? null,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(key, nextRecord);
        return [nextRecord, next] as const;
      });
      yield* persistMark(mark);
      yield* notifyChange();
      return {
        mark,
        driverWideOutage,
        // Driver-wide 5xx outage: do not churn accounts; back off instead.
        shouldFailover: !driverWideOutage,
        requestImmediateProbe: false,
      };
    }

    const key = markKey(input.identityKey, input.scope);

    if (input.kind === "quota_hard") {
      // Clear any in-flight canary on hard quota refusal.
      yield* Ref.update(canariesRef, (current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
      const validResetMs =
        input.resetAtMs != null && Number.isFinite(input.resetAtMs) && input.resetAtMs > nowMs
          ? input.resetAtMs
          : null;
      const mark = yield* Ref.modify(marksRef, (current) => {
        const prev = current.get(key);
        const burstCoalesced =
          prev !== undefined &&
          prev.kind === "quota_hard" &&
          prev.state === "closed" &&
          nowMs - prev.updatedAtMs <= BURST_COALESCE_MS;
        const strikes = burstCoalesced
          ? prev.strikes
          : prev?.kind === "quota_hard"
            ? prev.strikes + 1
            : 1;
        // If no resetAt is reported, use bounded backoff 15m/30m/60m so sniper still probes.
        const fallbackUntil =
          validResetMs ??
          nowMs + Math.min(60 * MINUTE_MS, QUOTA_SOFT_DURATION_MS * 2 ** Math.min(2, strikes - 1));
        const nextRecord: PoolHealthMarkRecord = {
          identityKey: input.identityKey,
          scope: input.scope,
          state: "closed",
          kind: "quota_hard",
          markedAtMs: nowMs,
          untilMs: fallbackUntil,
          strikes,
          epoch: prev?.epoch ?? 0,
          lastProbeStartedAtMs: prev?.lastProbeStartedAtMs ?? null,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(key, nextRecord);
        return [nextRecord, next] as const;
      });
      yield* persistMark(mark);
      yield* notifyChange();
      return {
        mark,
        driverWideOutage: false,
        shouldFailover: true,
        requestImmediateProbe: true,
      };
    }

    // Unconfirmed 429 (`throttle` or `unknown_limit`):
    // Strike 1 -> AIMD concurrency cap `max(1, active - 1)` for 2m + immediate probe.
    // Strike 2 within 10m while active <= 1 -> escalate to `quota_soft` (15m) and allow failover!
    const activeRuns = Math.max(1, input.activeRuns ?? 1);
    const { mark, escalated } = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      const burstCoalesced =
        prev !== undefined &&
        (prev.kind === "throttle" || prev.kind === "quota_soft") &&
        nowMs - prev.updatedAtMs <= BURST_COALESCE_MS;
      const inWindow =
        prev !== undefined &&
        (prev.kind === "throttle" || prev.kind === "quota_soft") &&
        nowMs - prev.markedAtMs <= THROTTLE_STRIKE_WINDOW_MS;
      const strikes = burstCoalesced ? prev.strikes : inWindow ? prev.strikes + 1 : 1;
      const shouldEscalate = strikes >= 2 && activeRuns <= 1;
      const nextRecord: PoolHealthMarkRecord = {
        identityKey: input.identityKey,
        scope: input.scope,
        state: shouldEscalate ? "closed" : "open",
        kind: shouldEscalate ? "quota_soft" : "throttle",
        markedAtMs: inWindow ? prev.markedAtMs : nowMs,
        untilMs: shouldEscalate ? nowMs + QUOTA_SOFT_DURATION_MS : nowMs + AIMD_BACKOFF_MS,
        strikes,
        epoch: prev?.epoch ?? 0,
        lastProbeStartedAtMs: prev?.lastProbeStartedAtMs ?? null,
        updatedAtMs: nowMs,
      };
      const next = new Map(current);
      next.set(key, nextRecord);
      return [{ mark: nextRecord, escalated: shouldEscalate }, next] as const;
    });

    if (!escalated) {
      yield* Ref.update(aimdRef, (current) => {
        const next = new Map(current);
        next.set(key, {
          maxConcurrentRuns: Math.max(1, activeRuns - 1),
          untilMs: nowMs + AIMD_BACKOFF_MS,
        });
        return next;
      });
    }
    yield* persistMark(mark);
    yield* notifyChange();
    return {
      mark,
      driverWideOutage: false,
      shouldFailover: escalated,
      requestImmediateProbe: true,
    };
  });

  const recordUsageObservation: PoolHealthTrackerShape["recordUsageObservation"] = Effect.fn(
    "PoolHealthTracker.recordUsageObservation",
  )(function* ({ identityKey, scope, probeStartedAtMs, windows, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);

    // Compute binding used% and future resets from the fresh reading.
    let maxUsed = 0;
    let allClearBelow90 = windows.length > 0;
    let anyAtOrAbove98 = false;
    let latestResetMs: number | null = null;
    for (const window of windows) {
      const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
      const used = expired ? 0 : window.usedPercent;
      if (used > maxUsed) maxUsed = used;
      if (used > REFUTATION_CLEAN_USED_PCT) allClearBelow90 = false;
      if (used >= REFUTATION_EXHAUSTED_USED_PCT) anyAtOrAbove98 = true;
      if (!expired && Number.isFinite(resetMs)) {
        if (latestResetMs === null || resetMs > latestResetMs) {
          latestResetMs = resetMs;
        }
      }
    }

    const updated = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      if (prev === undefined) {
        return [null, current] as const;
      }
      // Strict time-ordering invariant (closes Strangers-Burn refutation trap):
      // a reading started BEFORE the refusal mark can NEVER clear or refute it!
      if (probeStartedAtMs <= prev.markedAtMs) {
        return [null, current] as const;
      }

      if (prev.kind === "quota_hard") {
        // Confirmed quota refusal is cleared ONLY when a fresher probe proves the window rolled over
        // (resetsAt moved past prev.untilMs) and all windows are below 100%, OR when state is unproven
        // and the fresher reading shows headroom < 100%.
        const rolledOver =
          latestResetMs !== null &&
          prev.untilMs !== null &&
          latestResetMs > prev.untilMs + 1_000 &&
          maxUsed < 100;
        const unprovenConfirmedOpen = prev.state === "unproven" && maxUsed < 100;
        if (!rolledOver && !unprovenConfirmedOpen) {
          return [null, current] as const;
        }
        const nextRecord: PoolHealthMarkRecord = {
          ...prev,
          state: "open",
          untilMs: null,
          strikes: 0,
          epoch: prev.epoch + 1,
          lastProbeStartedAtMs: probeStartedAtMs,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(key, nextRecord);
        return [nextRecord, next] as const;
      }

      if (prev.kind === "throttle" || prev.kind === "quota_soft") {
        if (allClearBelow90) {
          const nextRecord: PoolHealthMarkRecord = {
            ...prev,
            state: "open",
            untilMs: null,
            strikes: 0,
            epoch: prev.state === "closed" ? prev.epoch + 1 : prev.epoch,
            lastProbeStartedAtMs: probeStartedAtMs,
            updatedAtMs: nowMs,
          };
          const next = new Map(current);
          next.set(key, nextRecord);
          return [nextRecord, next] as const;
        }
        if (anyAtOrAbove98) {
          const nextRecord: PoolHealthMarkRecord = {
            ...prev,
            state: "closed",
            kind: "quota_hard",
            untilMs: latestResetMs ?? nowMs + QUOTA_SOFT_DURATION_MS,
            lastProbeStartedAtMs: probeStartedAtMs,
            updatedAtMs: nowMs,
          };
          const next = new Map(current);
          next.set(key, nextRecord);
          return [nextRecord, next] as const;
        }
      }

      return [null, current] as const;
    });

    if (updated === null) return false;
    if (updated.state === "open") {
      yield* Ref.update(aimdRef, (current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
      yield* Ref.update(canariesRef, (current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    }
    yield* persistMark(updated);
    yield* notifyChange();
    return true;
  });

  const transitionToUnproven: PoolHealthTrackerShape["transitionToUnproven"] = Effect.fn(
    "PoolHealthTracker.transitionToUnproven",
  )(function* ({ identityKey, scope, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);
    const updated = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      if (prev === undefined || prev.state !== "closed") {
        return [null, current] as const;
      }
      if (prev.kind === "auth_broken") {
        return [null, current] as const;
      }
      const nextRecord: PoolHealthMarkRecord = {
        ...prev,
        state: "unproven",
        updatedAtMs: nowMs,
      };
      const next = new Map(current);
      next.set(key, nextRecord);
      return [nextRecord, next] as const;
    });
    if (updated === null) return false;
    yield* Ref.update(canariesRef, (current) => {
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    yield* persistMark(updated);
    yield* notifyChange();
    return true;
  });

  const tryClaimCanary: PoolHealthTrackerShape["tryClaimCanary"] = Effect.fn(
    "PoolHealthTracker.tryClaimCanary",
  )(function* ({ identityKey, scope, token, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);
    const marks = yield* Ref.get(marksRef);
    const record = marks.get(key);
    if (record?.state !== "unproven") return false;
    return yield* Ref.modify(canariesRef, (current) => {
      const existing = current.get(key);
      // Stale canary safety TTL (3 minutes) prevents deadlock if a worker dies before output.
      if (existing !== undefined && nowMs - existing.startedAtMs < 3 * MINUTE_MS) {
        return [false, current] as const;
      }
      const next = new Map(current);
      next.set(key, { token, startedAtMs: nowMs });
      return [true, next] as const;
    });
  });

  const recordFirstOutput: PoolHealthTrackerShape["recordFirstOutput"] = Effect.fn(
    "PoolHealthTracker.recordFirstOutput",
  )(function* ({ identityKey, scope, token, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);
    yield* Ref.update(canariesRef, (current) => {
      const existing = current.get(key);
      if (existing === undefined) return current;
      if (token !== undefined && existing.token !== token) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });

    const updated = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      if (prev === undefined || prev.state === "open") {
        return [null, current] as const;
      }
      if (prev.kind === "auth_broken") {
        return [null, current] as const;
      }
      const nextRecord: PoolHealthMarkRecord = {
        ...prev,
        state: "open",
        untilMs: null,
        strikes: 0,
        epoch: prev.epoch + 1,
        updatedAtMs: nowMs,
      };
      const next = new Map(current);
      next.set(key, nextRecord);
      return [nextRecord, next] as const;
    });
    if (updated === null) return false;
    yield* persistMark(updated);
    yield* notifyChange();
    return true;
  });

  const failCanary: PoolHealthTrackerShape["failCanary"] = Effect.fn(
    "PoolHealthTracker.failCanary",
  )(function* ({ identityKey, scope, token, resetAtMs, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);
    yield* Ref.update(canariesRef, (current) => {
      const existing = current.get(key);
      if (existing === undefined || existing.token !== token) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    const updated = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      if (prev === undefined) return [null, current] as const;
      const strikes = prev.strikes + 1;
      const expBackoffMs = Math.min(
        CANARY_BACKOFF_MAX_MS,
        CANARY_BACKOFF_MIN_MS * 2 ** Math.min(4, Math.max(0, strikes - 1)),
      );
      const validResetMs =
        resetAtMs != null && Number.isFinite(resetAtMs) && resetAtMs > nowMs ? resetAtMs : null;
      const nextRecord: PoolHealthMarkRecord = {
        ...prev,
        state: "closed",
        markedAtMs: nowMs,
        untilMs: validResetMs ?? nowMs + expBackoffMs,
        strikes,
        updatedAtMs: nowMs,
      };
      const next = new Map(current);
      next.set(key, nextRecord);
      return [nextRecord, next] as const;
    });
    if (updated !== null) {
      yield* persistMark(updated);
      yield* notifyChange();
    }
  });

  const clearAuthBroken: PoolHealthTrackerShape["clearAuthBroken"] = Effect.fn(
    "PoolHealthTracker.clearAuthBroken",
  )(function* (identityKey) {
    const key = markKey(identityKey, "*");
    const nowMs = yield* Clock.currentTimeMillis;
    const updated = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      if (prev?.kind !== "auth_broken" || prev.state === "open") {
        return [null, current] as const;
      }
      const nextRecord: PoolHealthMarkRecord = {
        ...prev,
        state: "open",
        untilMs: null,
        strikes: 0,
        epoch: prev.epoch + 1,
        updatedAtMs: nowMs,
      };
      const next = new Map(current);
      next.set(key, nextRecord);
      return [nextRecord, next] as const;
    });
    if (updated !== null) {
      yield* persistMark(updated);
      yield* notifyChange();
    }
  });

  const clearUnavailableModels: PoolHealthTrackerShape["clearUnavailableModels"] = (identityKey) =>
    Ref.update(unavailableModelsRef, (current) => {
      if (!current.has(identityKey)) return current;
      const next = new Map(current);
      next.delete(identityKey);
      return next;
    });

  const hasThreadMovedInEpoch: PoolHealthTrackerShape["hasThreadMovedInEpoch"] = (
    threadId,
    epochKey,
  ) => Ref.get(threadEpochRef).pipe(Effect.map((map) => map.get(threadId) === epochKey));

  const recordThreadVoluntaryMove: PoolHealthTrackerShape["recordThreadVoluntaryMove"] = Effect.fn(
    "PoolHealthTracker.recordThreadVoluntaryMove",
  )(function* (threadId, epochKey, providedNow) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    yield* Ref.update(threadEpochRef, (current) => {
      const next = new Map(current);
      next.set(threadId, epochKey);
      return next;
    });
    if (Option.isSome(sqlOption)) {
      yield* sqlOption.value`
        INSERT INTO provider_pool_thread_state (thread_id, last_voluntary_epoch_key, updated_at_ms)
        VALUES (${threadId}, ${epochKey}, ${nowMs})
        ON CONFLICT(thread_id) DO UPDATE SET
          last_voluntary_epoch_key = excluded.last_voluntary_epoch_key,
          updated_at_ms = excluded.updated_at_ms
      `.pipe(Effect.asVoid, Effect.ignore);
    }
  });

  const listActiveMarks: PoolHealthTrackerShape["listActiveMarks"] = () =>
    Ref.get(marksRef).pipe(
      Effect.map((marks) => Array.from(marks.values()).filter((record) => record.state !== "open")),
    );

  return PoolHealthTracker.of({
    getHealthViewForScope,
    getSummariesForIdentity,
    getEpoch,
    recordFailure,
    recordUsageObservation,
    transitionToUnproven,
    tryClaimCanary,
    recordFirstOutput,
    failCanary,
    clearAuthBroken,
    clearUnavailableModels,
    hasThreadMovedInEpoch,
    recordThreadVoluntaryMove,
    listActiveMarks,
    streamChanges: Stream.fromPubSub(changePubSub),
  });
});

export const layer = Layer.effect(PoolHealthTracker, makePoolHealthTracker);
