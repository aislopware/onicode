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
import { isUsageWindowExhaustedPercent } from "@onicode/shared/usageLimits";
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
const CANARY_TTL_MS = 3 * MINUTE_MS;
const CANARY_BACKOFF_MIN_MS = MINUTE_MS;
const CANARY_BACKOFF_MAX_MS = 15 * MINUTE_MS;
const REFUTATION_CLEAN_USED_PCT = 90;
const REFUTATION_EXHAUSTED_USED_PCT = 98;
const SCOPE_AUTH = "*:auth";
const SCOPE_CIRCUIT = "*:circuit";
const SCOPE_CRASH = "*:crash";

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

  /** Transitions a `closed` `quota_hard` mark to `unproven` (1-canary gate) when reset+jitter arrives. */
  readonly transitionToUnproven: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<boolean>;

  /** Expires a time-bounded non-`quota_hard` closed mark (`circuit_open`, `spawn_crash`, `quota_soft`) back to `open`. */
  readonly expireMarkToOpen: (input: {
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

  /** Releases an in-flight canary slot WITHOUT closing the account (pre-run abort / cancel / interrupt). */
  readonly releaseCanary: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token: string;
  }) => Effect.Effect<void>;

  /**
   * Releases the canary slot on FIRST model output (not end of run!), flipping `unproven -> open`
   * and incrementing the persisted `epoch` so all traffic immediately reclaims the account.
   * Never reopens a `closed` `quota_hard` mark from a concurrent earlier run.
   */
  readonly recordFirstOutput: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly token?: string | undefined;
    readonly runStartedAtMs?: number | undefined;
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

  /** Clears `auth_broken`, quota, and model-unavailable marks after re-auth, credit redemption, or catalog refresh. */
  readonly clearAuthBroken: (identityKey: string) => Effect.Effect<void>;
  readonly clearQuotaMarks: (identityKey: string) => Effect.Effect<void>;
  readonly clearUnavailableModels: (identityKey: string) => Effect.Effect<void>;

  /** Checks whether `threadId` already performed a voluntary move in `epochKey`. */
  readonly hasThreadMovedInEpoch: (threadId: ThreadId, epochKey: string) => Effect.Effect<boolean>;
  readonly recordThreadVoluntaryMove: (
    threadId: ThreadId,
    epochKey: string,
    nowMs?: number,
  ) => Effect.Effect<void>;

  /** Returns the current health mark for `(identityKey, scope)` if any. */
  readonly getMark: (
    identityKey: string,
    scope: string,
  ) => Effect.Effect<PoolHealthMarkRecord | undefined>;

  /** Returns whether `driver` is experiencing a driver-wide 5xx outage across >=2 identities. */
  readonly isDriverWideOutage: (
    driver: ProviderDriverKind,
    nowMs?: number,
  ) => Effect.Effect<boolean>;

  /** Returns all currently closed/unproven marks (used by the Reset-Boundary Sniper). */
  readonly listActiveMarks: () => Effect.Effect<ReadonlyArray<PoolHealthMarkRecord>>;

  /** Stream emitting whenever any mark transitions state (wakes Sniper + RecoveryWorker). */
  readonly streamChanges: Stream.Stream<void>;
}

export class PoolHealthTracker extends Context.Service<PoolHealthTracker, PoolHealthTrackerShape>()(
  "onicode/provider/PoolHealthTracker",
) {}

function effectiveMarkEpoch(record: PoolHealthMarkRecord | undefined, nowMs: number): number {
  if (record === undefined) return 0;
  if (
    record.state === "closed" &&
    record.kind !== "quota_hard" &&
    record.kind !== "auth_broken" &&
    record.untilMs !== null &&
    record.untilMs <= nowMs
  ) {
    return record.epoch + 1;
  }
  return record.epoch;
}

function compositeEpoch(
  marks: ReadonlyMap<string, PoolHealthMarkRecord>,
  identityKey: string,
  scope: string,
  nowMs: number,
): number {
  const legacyAuth = scope !== "*" ? marks.get(markKey(identityKey, "*")) : undefined;
  const legacyAuthEpoch = legacyAuth?.kind === "auth_broken" ? legacyAuth.epoch : 0;
  return (
    effectiveMarkEpoch(marks.get(markKey(identityKey, scope)), nowMs) +
    effectiveMarkEpoch(marks.get(markKey(identityKey, SCOPE_AUTH)), nowMs) +
    legacyAuthEpoch +
    effectiveMarkEpoch(marks.get(markKey(identityKey, SCOPE_CIRCUIT)), nowMs) +
    effectiveMarkEpoch(marks.get(markKey(identityKey, SCOPE_CRASH)), nowMs)
  );
}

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
      const authMark =
        marks.get(markKey(identityKey, SCOPE_AUTH)) ??
        (marks.get(markKey(identityKey, "*"))?.kind === "auth_broken"
          ? marks.get(markKey(identityKey, "*"))
          : undefined);
      const circuitMark = marks.get(markKey(identityKey, SCOPE_CIRCUIT));
      const crashMark = marks.get(markKey(identityKey, SCOPE_CRASH));
      const authBroken = authMark?.kind === "auth_broken" && authMark.state === "closed";
      const activeCircuit =
        circuitMark?.state === "closed" &&
        (circuitMark.untilMs === null || circuitMark.untilMs > nowMs)
          ? circuitMark
          : undefined;
      const activeCrash =
        crashMark?.state === "closed" && (crashMark.untilMs === null || crashMark.untilMs > nowMs)
          ? crashMark
          : undefined;
      const circuitOpen = activeCircuit !== undefined || activeCrash !== undefined;

      let effectiveState: ProviderPoolMemberHealthState = "open";
      let kind: ProviderPoolHealthMarkKind | undefined = scoped?.kind;
      let untilMs: number | null | undefined = scoped?.untilMs;
      const epoch = compositeEpoch(marks, identityKey, scope, nowMs);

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

      const quotaClosed =
        effectiveState === "closed" &&
        (scoped?.kind === "quota_hard" || scoped?.kind === "quota_soft");
      const scopedQuotaUntilMs = quotaClosed ? (scoped?.untilMs ?? null) : null;

      if (authBroken) {
        effectiveState = "closed";
        kind = "auth_broken";
        untilMs = null;
      } else if (circuitOpen) {
        const dominant = activeCrash ?? activeCircuit!;
        effectiveState = "closed";
        kind = dominant.kind;
        untilMs =
          dominant.untilMs !== null && scopedQuotaUntilMs !== null
            ? Math.max(dominant.untilMs, scopedQuotaUntilMs)
            : (scopedQuotaUntilMs ?? dominant.untilMs);
      }

      const rawCanary = canaries.get(markKey(identityKey, scope));
      const canaryActive = rawCanary !== undefined && nowMs - rawCanary.startedAtMs < CANARY_TTL_MS;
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
        ...(canaryActive ? { canaryInFlight: true } : {}),
        ...(effectiveMaxConcurrentRuns === undefined ? {} : { effectiveMaxConcurrentRuns }),
        ...(authBroken ? { authBroken: true } : {}),
        ...(circuitOpen ? { circuitOpen: true } : {}),
        ...(quotaClosed ? { quotaClosed: true } : {}),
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
      const rawCanary = canaries.get(markKey(record.identityKey, record.scope));
      const canaryInFlight =
        rawCanary !== undefined && nowMs - rawCanary.startedAtMs < CANARY_TTL_MS;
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
    Effect.all([Clock.currentTimeMillis, Ref.get(marksRef)]).pipe(
      Effect.map(([nowMs, marks]) => compositeEpoch(marks, identityKey, scope, nowMs)),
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
      const key = markKey(input.identityKey, SCOPE_AUTH);
      const mark = yield* Ref.modify(marksRef, (current) => {
        const prev = current.get(key);
        const nextRecord: PoolHealthMarkRecord = {
          identityKey: input.identityKey,
          scope: SCOPE_AUTH,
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

      const globalScope = input.kind === "spawn_crash" ? SCOPE_CRASH : SCOPE_CIRCUIT;
      const key = markKey(input.identityKey, globalScope);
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
          scope: globalScope,
          state: openCircuit ? "closed" : "open",
          kind: markKind,
          markedAtMs: inWindow ? prev.markedAtMs : nowMs,
          untilMs: openCircuit ? nowMs + openMs : null,
          strikes,
          epoch: effectiveMarkEpoch(prev, nowMs),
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
        // Parallel threads hitting an already-closed refusal share the same outage; only a refusal
        // after reopening or failing a canary counts as a repeat strike.
        const alreadyClosedQuota = prev?.kind === "quota_hard" && prev.state === "closed";
        const strikes = alreadyClosedQuota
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
          markedAtMs: alreadyClosedQuota ? prev.markedAtMs : nowMs,
          untilMs: alreadyClosedQuota ? Math.max(prev.untilMs ?? 0, fallbackUntil) : fallbackUntil,
          strikes,
          epoch: effectiveMarkEpoch(prev, nowMs),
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

    // Unconfirmed 429 (`throttle`/`unknown_limit`): preserve closed `quota_hard`, bounce
    // `unproven` back to `closed`, else Strike 1 -> AIMD cap + probe, Strike 2 -> `quota_soft`.
    const activeRuns = Math.max(1, input.activeRuns ?? 1);
    const { mark, escalated, preservedExisting } = yield* Ref.modify(
      marksRef,
      (
        current,
      ): readonly [
        {
          readonly mark: PoolHealthMarkRecord;
          readonly escalated: boolean;
          readonly preservedExisting: boolean;
        },
        ReadonlyMap<string, PoolHealthMarkRecord>,
      ] => {
        const prev = current.get(key);
        if (prev !== undefined && prev.kind === "quota_hard" && prev.state === "closed") {
          return [{ mark: prev, escalated: true, preservedExisting: true }, current] as const;
        }
        if (prev !== undefined && prev.state === "unproven") {
          const strikes = prev.strikes + 1;
          const expBackoffMs = Math.min(
            CANARY_BACKOFF_MAX_MS,
            CANARY_BACKOFF_MIN_MS * 2 ** Math.min(4, Math.max(0, strikes - 2)),
          );
          const nextRecord: PoolHealthMarkRecord = {
            ...prev,
            state: "closed",
            markedAtMs: nowMs,
            untilMs: nowMs + expBackoffMs,
            strikes,
            updatedAtMs: nowMs,
          };
          const next = new Map(current);
          next.set(key, nextRecord);
          return [{ mark: nextRecord, escalated: true, preservedExisting: false }, next] as const;
        }
        const burstCoalesced =
          prev !== undefined &&
          (prev.kind === "throttle" || prev.kind === "quota_soft") &&
          nowMs - prev.updatedAtMs <= BURST_COALESCE_MS;
        const inWindow =
          prev !== undefined &&
          (prev.kind === "throttle" || prev.kind === "quota_soft") &&
          nowMs - prev.markedAtMs <= THROTTLE_STRIKE_WINDOW_MS;
        const strikes = burstCoalesced ? prev.strikes : inWindow ? prev.strikes + 1 : 1;
        const shouldEscalate = (strikes >= 2 && activeRuns <= 1) || strikes >= 3;
        const nextRecord: PoolHealthMarkRecord = {
          identityKey: input.identityKey,
          scope: input.scope,
          state: shouldEscalate ? "closed" : "open",
          kind: shouldEscalate ? "quota_soft" : "throttle",
          markedAtMs: inWindow ? prev.markedAtMs : nowMs,
          untilMs: shouldEscalate ? nowMs + QUOTA_SOFT_DURATION_MS : nowMs + AIMD_BACKOFF_MS,
          strikes,
          epoch: effectiveMarkEpoch(prev, nowMs),
          lastProbeStartedAtMs: prev?.lastProbeStartedAtMs ?? null,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(key, nextRecord);
        return [
          { mark: nextRecord, escalated: shouldEscalate, preservedExisting: false },
          next,
        ] as const;
      },
    );

    if (preservedExisting) {
      return {
        mark,
        driverWideOutage: false,
        shouldFailover: true,
        requestImmediateProbe: false,
      };
    }
    if (mark.state === "closed") {
      yield* Ref.update(canariesRef, (current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    }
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

    // Compute binding used%, shortest-horizon active reset, and latest exhausted reset from the
    // fresh reading. Using the MINIMUM active reset for rollover prevents a 7d resetsAt from
    // falsely clearing a 5h block, while using the LATEST exhausted reset ensures a 99.x% weekly
    // cap isn't masked by a shorter non-exhausted 5h reset.
    let allClearBelow90 = windows.length > 0;
    let anyAtOrAbove98 = false;
    let anyExhausted = false;
    let earliestActiveResetMs: number | null = null;
    let latestExhaustedResetMs: number | null = null;
    let latestNearExhaustedResetMs: number | null = null;
    for (const window of windows) {
      const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      const expired = Number.isFinite(resetMs) && resetMs <= nowMs;
      const used = expired ? 0 : window.usedPercent;
      const windowExhausted = isUsageWindowExhaustedPercent(used);
      if (used > REFUTATION_CLEAN_USED_PCT) allClearBelow90 = false;
      if (used >= REFUTATION_EXHAUSTED_USED_PCT) anyAtOrAbove98 = true;
      if (windowExhausted) anyExhausted = true;
      if (!expired && Number.isFinite(resetMs)) {
        if (earliestActiveResetMs === null || resetMs < earliestActiveResetMs) {
          earliestActiveResetMs = resetMs;
        }
        if (
          windowExhausted &&
          (latestExhaustedResetMs === null || resetMs > latestExhaustedResetMs)
        ) {
          latestExhaustedResetMs = resetMs;
        }
        if (
          used >= REFUTATION_EXHAUSTED_USED_PCT &&
          (latestNearExhaustedResetMs === null || resetMs > latestNearExhaustedResetMs)
        ) {
          latestNearExhaustedResetMs = resetMs;
        }
      }
    }

    // A fresh authenticated usage reading strictly newer than an `auth_broken` mark proves
    // credentials recovered (even after silent OAuth refresh or offline re-auth).
    if (windows.length > 0) {
      const authKey = markKey(identityKey, SCOPE_AUTH);
      const clearedAuth = yield* Ref.modify(marksRef, (current) => {
        const authMark = current.get(authKey);
        if (
          authMark?.kind !== "auth_broken" ||
          authMark.state === "open" ||
          probeStartedAtMs <= authMark.markedAtMs
        ) {
          return [null, current] as const;
        }
        const nextRecord: PoolHealthMarkRecord = {
          ...authMark,
          state: "open",
          untilMs: null,
          strikes: 0,
          epoch: authMark.epoch + 1,
          lastProbeStartedAtMs: probeStartedAtMs,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(authKey, nextRecord);
        return [nextRecord, next] as const;
      });
      if (clearedAuth !== null) {
        yield* persistMark(clearedAuth);
        yield* notifyChange();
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
        // Historical cleared `quota_hard` rows stay open; periodic usage polls never resurrect them.
        if (prev.state === "open") {
          return [null, current] as const;
        }
        // If a fresh post-refusal probe confirms a window is still exhausted with a future reset
        // (e.g. a 99.8% weekly cap behind a shorter 5h/fallback deadline), keep or re-close the
        // mark until the latest exhausted reset instead of wasting a canary or clearing early.
        if (
          anyExhausted &&
          latestExhaustedResetMs !== null &&
          latestExhaustedResetMs > nowMs &&
          (prev.state === "unproven" ||
            prev.untilMs === null ||
            latestExhaustedResetMs > prev.untilMs)
        ) {
          const nextRecord: PoolHealthMarkRecord = {
            ...prev,
            state: "closed",
            untilMs: Math.max(prev.untilMs ?? 0, latestExhaustedResetMs),
            lastProbeStartedAtMs: probeStartedAtMs,
            updatedAtMs: nowMs,
          };
          const next = new Map(current);
          next.set(key, nextRecord);
          return [nextRecord, next] as const;
        }
        // Clear `quota_hard` only after `prev.untilMs` on non-exhausted windows for Strike 1,
        // keeping `strikes` intact until `recordFirstOutput` proves a real turn succeeded.
        const confirmedPastReset =
          prev.untilMs !== null &&
          nowMs >= prev.untilMs &&
          prev.strikes <= 1 &&
          windows.length > 0 &&
          !anyExhausted;
        if (!confirmedPastReset) {
          return [null, current] as const;
        }
        const nextRecord: PoolHealthMarkRecord = {
          ...prev,
          state: "open",
          untilMs: null,
          strikes: prev.strikes,
          epoch: prev.epoch + 1,
          lastProbeStartedAtMs: probeStartedAtMs,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(key, nextRecord);
        return [nextRecord, next] as const;
      }

      if (prev.kind === "throttle" || prev.kind === "quota_soft") {
        if (prev.state === "open" && prev.strikes === 0) {
          return [null, current] as const;
        }
        const expiredOrStale =
          (prev.untilMs !== null && nowMs >= prev.untilMs) ||
          (prev.kind === "throttle" && nowMs - prev.markedAtMs > THROTTLE_STRIKE_WINDOW_MS);
        if (allClearBelow90) {
          const nextRecord: PoolHealthMarkRecord = {
            ...prev,
            state: "open",
            untilMs: null,
            strikes: 0,
            epoch:
              prev.state === "closed"
                ? Math.max(prev.epoch + 1, effectiveMarkEpoch(prev, nowMs))
                : prev.epoch,
            lastProbeStartedAtMs: probeStartedAtMs,
            updatedAtMs: nowMs,
          };
          const next = new Map(current);
          next.set(key, nextRecord);
          return [nextRecord, next] as const;
        }
        if (!expiredOrStale && (anyAtOrAbove98 || anyExhausted)) {
          const nextRecord: PoolHealthMarkRecord = {
            ...prev,
            state: "closed",
            kind: "quota_hard",
            untilMs:
              latestExhaustedResetMs ??
              latestNearExhaustedResetMs ??
              earliestActiveResetMs ??
              nowMs + QUOTA_SOFT_DURATION_MS,
            epoch: effectiveMarkEpoch(prev, nowMs),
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
    if (updated.state === "open" || updated.state === "closed") {
      if (updated.state === "open") {
        yield* Ref.update(aimdRef, (current) => {
          if (!current.has(key)) return current;
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      }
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
      if (prev === undefined || prev.state !== "closed" || prev.kind !== "quota_hard") {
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

  const expireMarkToOpen: PoolHealthTrackerShape["expireMarkToOpen"] = Effect.fn(
    "PoolHealthTracker.expireMarkToOpen",
  )(function* ({ identityKey, scope, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);
    const updated = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      if (
        prev === undefined ||
        prev.state !== "closed" ||
        prev.kind === "quota_hard" ||
        prev.kind === "auth_broken" ||
        prev.untilMs === null ||
        prev.untilMs > nowMs
      ) {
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
      if (existing !== undefined && nowMs - existing.startedAtMs < CANARY_TTL_MS) {
        return [false, current] as const;
      }
      const next = new Map(current);
      next.set(key, { token, startedAtMs: nowMs });
      return [true, next] as const;
    });
  });

  const releaseCanary: PoolHealthTrackerShape["releaseCanary"] = Effect.fn(
    "PoolHealthTracker.releaseCanary",
  )(function* ({ identityKey, scope, token }) {
    const key = markKey(identityKey, scope);
    const released = yield* Ref.modify(canariesRef, (current) => {
      const existing = current.get(key);
      if (existing === undefined || existing.token !== token) return [false, current] as const;
      const next = new Map(current);
      next.delete(key);
      return [true, next] as const;
    });
    if (released) {
      yield* notifyChange();
    }
  });

  const recordFirstOutput: PoolHealthTrackerShape["recordFirstOutput"] = Effect.fn(
    "PoolHealthTracker.recordFirstOutput",
  )(function* ({ identityKey, scope, token, runStartedAtMs, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);

    // Clear `auth_broken` if a run started AFTER the auth failure actually produced output.
    if (runStartedAtMs !== undefined) {
      const authKey = markKey(identityKey, SCOPE_AUTH);
      const clearedAuth = yield* Ref.modify(marksRef, (current) => {
        const authMark = current.get(authKey);
        if (
          authMark?.kind !== "auth_broken" ||
          authMark.state === "open" ||
          runStartedAtMs < authMark.markedAtMs
        ) {
          return [null, current] as const;
        }
        const nextRecord: PoolHealthMarkRecord = {
          ...authMark,
          state: "open",
          untilMs: null,
          strikes: 0,
          epoch: authMark.epoch + 1,
          updatedAtMs: nowMs,
        };
        const next = new Map(current);
        next.set(authKey, nextRecord);
        return [nextRecord, next] as const;
      });
      if (clearedAuth !== null) {
        yield* persistMark(clearedAuth);
        yield* notifyChange();
      }
    }

    const activeCanary = (yield* Ref.get(canariesRef)).get(key);
    const activeCanaryValid =
      activeCanary !== undefined && nowMs - activeCanary.startedAtMs < CANARY_TTL_MS;
    if (token !== undefined && activeCanaryValid && activeCanary.token !== token) {
      return false;
    }

    const { updated, reopenedFromUnproven } = yield* Ref.modify(
      marksRef,
      (
        current,
      ): readonly [
        {
          readonly updated: PoolHealthMarkRecord | null;
          readonly reopenedFromUnproven: boolean;
        },
        ReadonlyMap<string, PoolHealthMarkRecord>,
      ] => {
        const prev = current.get(key);
        if (prev === undefined) {
          return [{ updated: null, reopenedFromUnproven: false }, current] as const;
        }
        if (
          token === undefined &&
          runStartedAtMs !== undefined &&
          runStartedAtMs < prev.markedAtMs
        ) {
          return [{ updated: null, reopenedFromUnproven: false }, current] as const;
        }
        // Once a real post-probe turn succeeds on an open `quota_hard` or `throttle` mark, reset strikes.
        if (prev.state === "open") {
          if ((prev.kind !== "quota_hard" && prev.kind !== "throttle") || prev.strikes === 0) {
            return [{ updated: null, reopenedFromUnproven: false }, current] as const;
          }
          const nextRecord: PoolHealthMarkRecord = {
            ...prev,
            strikes: 0,
            updatedAtMs: nowMs,
          };
          const next = new Map(current);
          next.set(key, nextRecord);
          return [{ updated: nextRecord, reopenedFromUnproven: false }, next] as const;
        }
        // ONLY transition `unproven -> open`! A concurrent earlier run finishing on a `closed`
        // `quota_hard` account must NEVER wipe the quota block and reopen the account.
        if (prev.state !== "unproven") {
          return [{ updated: null, reopenedFromUnproven: false }, current] as const;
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
        return [{ updated: nextRecord, reopenedFromUnproven: true }, next] as const;
      },
    );
    if (updated === null) return false;
    if (reopenedFromUnproven) {
      yield* Ref.update(canariesRef, (current) => {
        const existing = current.get(key);
        if (existing === undefined) return current;
        if (token !== undefined && existing.token !== token) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    }
    yield* persistMark(updated);
    if (reopenedFromUnproven) {
      yield* notifyChange();
    }
    return reopenedFromUnproven;
  });

  const failCanary: PoolHealthTrackerShape["failCanary"] = Effect.fn(
    "PoolHealthTracker.failCanary",
  )(function* ({ identityKey, scope, token, resetAtMs, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const key = markKey(identityKey, scope);
    const ownedToken = yield* Ref.modify(canariesRef, (current) => {
      const existing = current.get(key);
      if (existing === undefined) return [true, current] as const;
      if (existing.token !== token) return [false, current] as const;
      const next = new Map(current);
      next.delete(key);
      return [true, next] as const;
    });
    if (!ownedToken) return;
    const updated = yield* Ref.modify(marksRef, (current) => {
      const prev = current.get(key);
      // Only re-close if still `unproven`; never clobber an account already confirmed `open`.
      if (prev === undefined || prev.state !== "unproven") return [null, current] as const;
      const strikes = prev.strikes + 1;
      // First refusal sets strikes=1; first canary failure bumps to 2 -> start at 1m (2^0 * 1m),
      // then 2m, 4m, 8m, capped at 15m.
      const expBackoffMs = Math.min(
        CANARY_BACKOFF_MAX_MS,
        CANARY_BACKOFF_MIN_MS * 2 ** Math.min(4, Math.max(0, strikes - 2)),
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
    const nowMs = yield* Clock.currentTimeMillis;
    const keysToClear = [markKey(identityKey, SCOPE_AUTH), markKey(identityKey, "*")];
    const updatedRecords: Array<PoolHealthMarkRecord> = [];
    yield* Ref.update(marksRef, (current) => {
      let next: Map<string, PoolHealthMarkRecord> | null = null;
      for (const key of keysToClear) {
        const prev = current.get(key);
        if (prev?.kind !== "auth_broken" || prev.state === "open") continue;
        next ??= new Map(current);
        const nextRecord: PoolHealthMarkRecord = {
          ...prev,
          state: "open",
          untilMs: null,
          strikes: 0,
          epoch: prev.epoch + 1,
          updatedAtMs: nowMs,
        };
        next.set(key, nextRecord);
        updatedRecords.push(nextRecord);
      }
      return next ?? current;
    });
    for (const record of updatedRecords) {
      yield* persistMark(record);
    }
    if (updatedRecords.length > 0) {
      yield* notifyChange();
    }
  });

  const clearQuotaMarks: PoolHealthTrackerShape["clearQuotaMarks"] = Effect.fn(
    "PoolHealthTracker.clearQuotaMarks",
  )(function* (identityKey) {
    const nowMs = yield* Clock.currentTimeMillis;
    const updatedRecords: Array<PoolHealthMarkRecord> = [];
    const clearedKeys: Array<string> = [];
    yield* Ref.update(marksRef, (current) => {
      let next: Map<string, PoolHealthMarkRecord> | null = null;
      for (const [key, prev] of current) {
        if (prev.identityKey !== identityKey) continue;
        if (prev.kind !== "quota_hard" && prev.kind !== "quota_soft" && prev.kind !== "throttle") {
          continue;
        }
        if (prev.state === "open" && prev.strikes === 0) continue;
        next ??= new Map(current);
        const nextRecord: PoolHealthMarkRecord = {
          ...prev,
          state: "open",
          untilMs: null,
          strikes: 0,
          epoch: prev.state === "open" ? prev.epoch : prev.epoch + 1,
          updatedAtMs: nowMs,
        };
        next.set(key, nextRecord);
        updatedRecords.push(nextRecord);
        clearedKeys.push(key);
      }
      return next ?? current;
    });
    if (clearedKeys.length > 0) {
      yield* Ref.update(canariesRef, (current) => {
        let next: Map<string, InFlightCanary> | null = null;
        for (const key of clearedKeys) {
          if (!current.has(key)) continue;
          next ??= new Map(current);
          next.delete(key);
        }
        return next ?? current;
      });
      yield* Ref.update(aimdRef, (current) => {
        let next: Map<string, AimdLimit> | null = null;
        for (const key of clearedKeys) {
          if (!current.has(key)) continue;
          next ??= new Map(current);
          next.delete(key);
        }
        return next ?? current;
      });
    }
    for (const record of updatedRecords) {
      yield* persistMark(record);
    }
    if (updatedRecords.length > 0) {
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

  const getMark: PoolHealthTrackerShape["getMark"] = (identityKey, scope) =>
    Ref.get(marksRef).pipe(Effect.map((marks) => marks.get(markKey(identityKey, scope))));

  const checkDriverWideOutage: PoolHealthTrackerShape["isDriverWideOutage"] = Effect.fn(
    "PoolHealthTracker.isDriverWideOutage",
  )(function* (driver, providedNow) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const events = (yield* Ref.get(driver5xxRef)).get(driver) ?? [];
    return isDriverWideOutage(events, nowMs);
  });

  const listActiveMarks: PoolHealthTrackerShape["listActiveMarks"] = () =>
    Ref.get(marksRef).pipe(
      Effect.map((marks) => Array.from(marks.values()).filter((record) => record.state !== "open")),
    );

  return PoolHealthTracker.of({
    getHealthViewForScope,
    getSummariesForIdentity,
    getEpoch,
    getMark,
    isDriverWideOutage: checkDriverWideOutage,
    recordFailure,
    recordUsageObservation,
    transitionToUnproven,
    expireMarkToOpen,
    tryClaimCanary,
    releaseCanary,
    recordFirstOutput,
    failCanary,
    clearAuthBroken,
    clearQuotaMarks,
    clearUnavailableModels,
    hasThreadMovedInEpoch,
    recordThreadVoluntaryMove,
    listActiveMarks,
    streamChanges: Stream.fromPubSub(changePubSub),
  });
});

export const layer = Layer.effect(PoolHealthTracker, makePoolHealthTracker);
