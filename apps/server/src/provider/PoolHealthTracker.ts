import { TrimmedNonEmptyString } from "@onicode/contracts/baseSchemas";
import type {
  ProviderPoolHealthMarkKind,
  ProviderPoolHealthMarkSummary,
} from "@onicode/contracts/providerPool";
import type { ServerProviderUsageWindow } from "@onicode/contracts/providerUsageLimits";
import {
  MODEL_MARK_SCOPE_PREFIX,
  type PoolHealthMemberView,
  poolHealthViewFromMarks,
} from "@onicode/shared/providerPools";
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

import type { PoolFailureSignalKind } from "./poolFailureClassifier.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** Parallel runs refused together are one event, and so is a run's first retry. */
const LIMIT_COALESCE_MS = 30_000;
const LIMIT_STRIKE_WINDOW_MS = 10 * MINUTE_MS;
const LIMIT_CLOSED_MS = 15 * MINUTE_MS;
/** A clean reading may lift a first-strike quota mark early once it is this much newer. */
const EARLY_LIFT_MIN_AGE_MS = 10 * MINUTE_MS;
const EARLY_LIFT_MAX_USED_PERCENT = 90;
/** A refusal this long after the last mark ran out starts a new count. */
const STRIKE_MEMORY_MS = 6 * HOUR_MS;
const SCOPE_AUTH = "*:auth";

/** The signals that say something about the account. The transient ones never reach the tracker. */
export type AccountFailureKind = Extract<
  PoolFailureSignalKind,
  "quota" | "limit" | "auth" | "model_unavailable"
>;

export interface PoolHealthMarkRecord {
  readonly identityKey: string;
  readonly scope: string;
  readonly kind: ProviderPoolHealthMarkKind;
  /** When the latest refusal was recorded. */
  readonly markedAtMs: number;
  /** The account is closed for this scope until then; `null` when it is open. */
  readonly untilMs: number | null;
  /** Refusals in a row without a completed run between them. */
  readonly strikes: number;
}

export function isMarkClosed(mark: PoolHealthMarkRecord, nowMs: number): boolean {
  return mark.untilMs !== null && mark.untilMs > nowMs;
}

export interface PoolHealthTrackerShape {
  /** Health of every marked account for one meter scope and the given model. */
  readonly getHealthView: (input: {
    readonly scope: string;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<ReadonlyMap<string, PoolHealthMemberView>>;

  /** The marks that close an account now, for `ServerProvider.poolHealth`. */
  readonly getSummariesForIdentity: (
    identityKey: string,
    nowMs?: number,
  ) => Effect.Effect<ReadonlyArray<ProviderPoolHealthMarkSummary>>;

  /**
   * Records what a failed run says about its account. Safe to repeat for the same failure:
   * `failedAtMs` at or before the mark's own time changes nothing.
   */
  readonly recordFailure: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly kind: AccountFailureKind;
    readonly failedAtMs: number;
    readonly resetAtMs?: number | null | undefined;
    readonly model?: string | undefined;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<{
    readonly mark: PoolHealthMarkRecord;
    readonly changed: boolean;
    /** The account was open for this scope until now. */
    readonly closes: boolean;
  }>;

  /** A run that started after a mark and finished proves the account works again. */
  readonly recordSuccess: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly model?: string | undefined;
    readonly runStartedAtMs: number;
  }) => Effect.Effect<boolean>;

  /** Lets a clearly newer and clean reading lift a quota mark before its deadline. */
  readonly recordUsageObservation: (input: {
    readonly identityKey: string;
    readonly scope: string;
    readonly checkedAtMs: number;
    readonly windows: ReadonlyArray<ServerProviderUsageWindow>;
    readonly nowMs?: number | undefined;
  }) => Effect.Effect<boolean>;

  readonly clearAuth: (identityKey: string) => Effect.Effect<boolean>;
  readonly clearQuota: (identityKey: string) => Effect.Effect<boolean>;

  readonly getMark: (
    identityKey: string,
    scope: string,
  ) => Effect.Effect<PoolHealthMarkRecord | undefined>;
  readonly listMarks: () => Effect.Effect<ReadonlyArray<PoolHealthMarkRecord>>;

  /** Emits after any mark changes. */
  readonly streamChanges: Stream.Stream<void>;
}

export class PoolHealthTracker extends Context.Service<PoolHealthTracker, PoolHealthTrackerShape>()(
  "onicode/provider/PoolHealthTracker",
) {}

function markKey(identityKey: string, scope: string): string {
  return `${identityKey}\u0000${scope}`;
}

function markScope(kind: AccountFailureKind, scope: string, model: string | undefined): string {
  if (kind === "auth") return SCOPE_AUTH;
  if (kind === "model_unavailable") return `${MODEL_MARK_SCOPE_PREFIX}${model ?? scope}`;
  return scope;
}

function backoffMs(baseMs: number, strikes: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(10, Math.max(0, strikes - 1)));
}

/** The next state of one mark after a refusal, or the same mark when it is already covered. */
function markAfterFailure(input: {
  readonly previous: PoolHealthMarkRecord | undefined;
  readonly identityKey: string;
  readonly scope: string;
  readonly kind: AccountFailureKind;
  readonly failedAtMs: number;
  readonly resetAtMs?: number | null | undefined;
  readonly nowMs: number;
}): PoolHealthMarkRecord {
  const { previous, kind, failedAtMs, nowMs } = input;
  const resetAtMs =
    input.resetAtMs != null && Number.isFinite(input.resetAtMs) ? input.resetAtMs : null;
  // A sweep may report a refusal again after the account opened, and that closes nothing.
  const closed = previous !== undefined && isMarkClosed(previous, failedAtMs);
  // Runs refused together arrive in any order, and the one that names the spent plan decides.
  const saysMore =
    previous !== undefined &&
    kind === "quota" &&
    previous.strikes > 0 &&
    previous.markedAtMs - failedAtMs < LIMIT_COALESCE_MS &&
    (previous.kind === "throttle" ||
      // A mark that was lifted early stays lifted.
      (isMarkClosed(previous, nowMs) && (resetAtMs ?? 0) > previous.untilMs!));
  if (previous !== undefined && failedAtMs <= previous.markedAtMs && !saysMore) return previous;
  const base = {
    identityKey: input.identityKey,
    scope: input.scope,
    markedAtMs: Math.max(failedAtMs, previous?.markedAtMs ?? 0),
  };

  if (kind === "limit") {
    // A bare 429 never shortens or weakens what is already known about the account.
    if (closed) return previous;
    const recent =
      previous?.kind === "throttle" &&
      previous.strikes > 0 &&
      failedAtMs - previous.markedAtMs <= LIMIT_STRIKE_WINDOW_MS;
    if (recent && failedAtMs - previous.markedAtMs < LIMIT_COALESCE_MS) return previous;
    // After a quota mark ran out, a 429 is that same plan still refusing.
    const afterQuota =
      previous !== undefined &&
      (previous.kind === "quota_hard" || previous.kind === "quota_soft") &&
      previous.strikes > 0 &&
      previous.untilMs !== null &&
      failedAtMs - previous.untilMs <= LIMIT_STRIKE_WINDOW_MS;
    if (!recent && !afterQuota) {
      return { ...base, kind: "throttle", untilMs: null, strikes: 1 };
    }
    const strikes = previous!.strikes + 1;
    return {
      ...base,
      kind: "quota_soft",
      untilMs: Math.max(resetAtMs ?? 0, failedAtMs + LIMIT_CLOSED_MS),
      strikes,
    };
  }

  const markKind: ProviderPoolHealthMarkKind =
    kind === "quota" ? "quota_hard" : kind === "auth" ? "auth_broken" : "model_unavailable";
  const sameFamily =
    previous !== undefined &&
    (previous.kind === markKind || (kind === "quota" && previous.kind === "quota_soft"));
  if (closed && sameFamily) {
    // Every run that was already going when the account closed reports the same outage.
    return {
      ...previous,
      kind: markKind,
      markedAtMs: base.markedAtMs,
      untilMs: Math.max(previous.untilMs!, resetAtMs ?? 0),
    };
  }
  const remembered =
    sameFamily && previous.untilMs !== null && failedAtMs - previous.untilMs <= STRIKE_MEMORY_MS;
  const strikes = (remembered ? previous.strikes : 0) + 1;
  // A reported reset decides. The backoff is a floor, so a reset that has passed, or that keeps
  // turning out wrong, cannot make a refused account look usable straight away. It counts from the
  // refusal: the recovery sweep may report one long after it happened.
  const fallbackMs =
    kind === "quota"
      ? resetAtMs === null
        ? backoffMs(15 * MINUTE_MS, strikes, HOUR_MS)
        : backoffMs(MINUTE_MS, strikes, 15 * MINUTE_MS)
      : backoffMs(15 * MINUTE_MS, strikes, 6 * HOUR_MS);
  return {
    ...base,
    kind: markKind,
    untilMs: Math.max(resetAtMs ?? 0, failedAtMs + fallbackMs),
    strikes,
  };
}

/** A mark this long past its deadline says nothing any more, and its account may be gone. */
const MARK_KEPT_MS = 30 * 24 * HOUR_MS;

const STORED_KINDS: ReadonlySet<string> = new Set([
  "quota_hard",
  "quota_soft",
  "throttle",
  "auth_broken",
  "model_unavailable",
] satisfies ReadonlyArray<ProviderPoolHealthMarkKind>);

const makePoolHealthTracker = Effect.gen(function* () {
  const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
  const changePubSub = yield* PubSub.sliding<void>(64);
  const marksRef = yield* Ref.make<ReadonlyMap<string, PoolHealthMarkRecord>>(new Map());

  if (Option.isSome(sqlOption)) {
    const keptSinceMs = (yield* Clock.currentTimeMillis) - MARK_KEPT_MS;
    yield* sqlOption.value`
      DELETE FROM provider_pool_health_marks
      WHERE updated_at_ms < ${keptSinceMs} AND COALESCE(until_ms, 0) < ${keptSinceMs}
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider-pool.health.prune-failed", { cause }),
      ),
    );
    const rows = yield* sqlOption.value<{
      readonly identity_key: string;
      readonly scope: string;
      readonly state: string;
      readonly kind: string;
      readonly marked_at_ms: number;
      readonly until_ms: number | null;
      readonly strikes: number;
      readonly updated_at_ms: number;
    }>`
      SELECT identity_key, scope, state, kind, marked_at_ms, until_ms, strikes, updated_at_ms
      FROM provider_pool_health_marks
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider-pool.health.load-failed", { cause }).pipe(Effect.as([])),
      ),
    );
    const loaded = new Map<string, PoolHealthMarkRecord>();
    for (const row of rows) {
      // Older versions also stored crash and outage marks, which no longer close an account.
      if (!STORED_KINDS.has(row.kind)) continue;
      const kind = row.kind as ProviderPoolHealthMarkKind;
      const untilMs =
        // A cleared mark still remembers which failures it has already counted.
        row.state !== "closed" || row.strikes <= 0
          ? null
          : (row.until_ms ?? (kind === "auth_broken" ? row.updated_at_ms + 15 * MINUTE_MS : null));
      loaded.set(markKey(row.identity_key, row.scope), {
        identityKey: row.identity_key,
        scope: row.scope,
        kind,
        markedAtMs: row.marked_at_ms,
        untilMs,
        strikes: row.strikes,
      });
    }
    yield* Ref.set(marksRef, loaded);
  }

  const persist = (record: PoolHealthMarkRecord, nowMs: number) =>
    Option.isNone(sqlOption)
      ? Effect.void
      : sqlOption.value`
          INSERT INTO provider_pool_health_marks (
            identity_key, scope, state, kind, marked_at_ms, until_ms,
            strikes, epoch, last_probe_started_at_ms, updated_at_ms
          ) VALUES (
            ${record.identityKey}, ${record.scope}, ${record.untilMs === null ? "open" : "closed"},
            ${record.kind}, ${record.markedAtMs}, ${record.untilMs}, ${record.strikes}, 0, NULL,
            ${nowMs}
          )
          ON CONFLICT(identity_key, scope) DO UPDATE SET
            state = excluded.state,
            kind = excluded.kind,
            marked_at_ms = excluded.marked_at_ms,
            until_ms = excluded.until_ms,
            strikes = excluded.strikes,
            updated_at_ms = excluded.updated_at_ms
        `.pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("provider-pool.health.save-failed", { scope: record.scope, cause }),
          ),
        );

  /** Applies `change` to each mark it returns a new value for; reports whether any changed. */
  const updateMarks = Effect.fnUntraced(function* (
    nowMs: number,
    change: (mark: PoolHealthMarkRecord) => PoolHealthMarkRecord,
  ) {
    const changed = yield* Ref.modify(marksRef, (current) => {
      const updated: Array<PoolHealthMarkRecord> = [];
      const next = new Map(current);
      for (const [key, mark] of current) {
        const result = change(mark);
        if (result === mark) continue;
        next.set(key, result);
        updated.push(result);
      }
      return [updated, updated.length === 0 ? current : next] as const;
    });
    for (const mark of changed) yield* persist(mark, nowMs);
    if (changed.length > 0) yield* PubSub.publish(changePubSub, undefined);
    return changed.length > 0;
  });

  const summarize = (
    mark: PoolHealthMarkRecord,
    nowMs: number,
  ): ProviderPoolHealthMarkSummary | undefined =>
    isMarkClosed(mark, nowMs)
      ? {
          scope: TrimmedNonEmptyString.make(mark.scope),
          state: "closed",
          kind: mark.kind,
          until: DateTime.formatIso(DateTime.makeUnsafe(mark.untilMs!)),
          strikes: mark.strikes,
          epoch: 0,
        }
      : undefined;

  const closedByIdentity = Effect.fnUntraced(function* (nowMs: number) {
    const result = new Map<string, Array<ProviderPoolHealthMarkSummary>>();
    for (const mark of (yield* Ref.get(marksRef)).values()) {
      const summary = summarize(mark, nowMs);
      if (summary === undefined) continue;
      const list = result.get(mark.identityKey);
      if (list === undefined) result.set(mark.identityKey, [summary]);
      else list.push(summary);
    }
    return result;
  });

  const getHealthView: PoolHealthTrackerShape["getHealthView"] = Effect.fn(
    "PoolHealthTracker.getHealthView",
  )(function* ({ scope, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const view = new Map<string, PoolHealthMemberView>();
    for (const [identityKey, marks] of yield* closedByIdentity(nowMs)) {
      const health = poolHealthViewFromMarks(marks, scope, nowMs);
      if (health !== undefined) view.set(identityKey, health);
    }
    return view;
  });

  // Untraced: every status reading of every account asks, and most have no mark.
  const getSummariesForIdentity: PoolHealthTrackerShape["getSummariesForIdentity"] =
    Effect.fnUntraced(function* (identityKey, providedNow) {
      const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
      return (yield* closedByIdentity(nowMs)).get(identityKey) ?? [];
    });

  const recordFailure: PoolHealthTrackerShape["recordFailure"] = Effect.fn(
    "PoolHealthTracker.recordFailure",
  )(function* (input) {
    const nowMs = input.nowMs ?? (yield* Clock.currentTimeMillis);
    const scope = markScope(input.kind, input.scope, input.model);
    const key = markKey(input.identityKey, scope);
    const { mark, changed, closes } = yield* Ref.modify(marksRef, (current) => {
      const previous = current.get(key);
      const mark = markAfterFailure({ ...input, previous, scope, nowMs });
      const changed = mark !== previous;
      const closes =
        isMarkClosed(mark, nowMs) && (previous === undefined || !isMarkClosed(previous, nowMs));
      return [
        { mark, changed, closes },
        changed ? new Map(current).set(key, mark) : current,
      ] as const;
    });
    if (changed) {
      yield* persist(mark, nowMs);
      yield* PubSub.publish(changePubSub, undefined);
    }
    return { mark, changed, closes };
  });

  const recordSuccess: PoolHealthTrackerShape["recordSuccess"] = Effect.fn(
    "PoolHealthTracker.recordSuccess",
  )(function* ({ identityKey, scope, model, runStartedAtMs }) {
    const nowMs = yield* Clock.currentTimeMillis;
    const proven = new Set([scope, SCOPE_AUTH, `${MODEL_MARK_SCOPE_PREFIX}${model ?? scope}`]);
    return yield* updateMarks(nowMs, (mark) =>
      mark.identityKey === identityKey &&
      proven.has(mark.scope) &&
      mark.strikes > 0 &&
      runStartedAtMs > mark.markedAtMs
        ? { ...mark, untilMs: null, strikes: 0 }
        : mark,
    );
  });

  const recordUsageObservation: PoolHealthTrackerShape["recordUsageObservation"] = Effect.fn(
    "PoolHealthTracker.recordUsageObservation",
  )(function* ({ identityKey, scope, checkedAtMs, windows, nowMs: providedNow }) {
    const nowMs = providedNow ?? (yield* Clock.currentTimeMillis);
    const clean =
      windows.length > 0 &&
      windows.every((window) => {
        const resetMs = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
        return resetMs <= nowMs || window.usedPercent < EARLY_LIFT_MAX_USED_PERCENT;
      });
    if (!clean) return false;
    // The provider's own refusal outranks its usage page, so a reading lifts a mark once. If the
    // account refuses again, only its deadline or a completed run opens it.
    return yield* updateMarks(nowMs, (mark) =>
      mark.identityKey === identityKey &&
      mark.scope === scope &&
      mark.kind === "quota_hard" &&
      mark.strikes === 1 &&
      isMarkClosed(mark, nowMs) &&
      checkedAtMs - mark.markedAtMs >= EARLY_LIFT_MIN_AGE_MS
        ? { ...mark, untilMs: nowMs }
        : mark,
    );
  });

  const clearKinds = (kinds: ReadonlyArray<ProviderPoolHealthMarkKind>) =>
    Effect.fnUntraced(function* (identityKey: string) {
      const nowMs = yield* Clock.currentTimeMillis;
      return yield* updateMarks(nowMs, (mark) =>
        mark.identityKey === identityKey && kinds.includes(mark.kind) && mark.strikes > 0
          ? { ...mark, untilMs: null, strikes: 0 }
          : mark,
      );
    });

  const getMark: PoolHealthTrackerShape["getMark"] = (identityKey, scope) =>
    Ref.get(marksRef).pipe(Effect.map((marks) => marks.get(markKey(identityKey, scope))));

  const listMarks: PoolHealthTrackerShape["listMarks"] = () =>
    Ref.get(marksRef).pipe(Effect.map((marks) => Array.from(marks.values())));

  return PoolHealthTracker.of({
    getHealthView,
    getSummariesForIdentity,
    recordFailure,
    recordSuccess,
    recordUsageObservation,
    clearAuth: clearKinds(["auth_broken"]),
    clearQuota: clearKinds(["quota_hard", "quota_soft", "throttle"]),
    getMark,
    listMarks,
    streamChanges: Stream.fromPubSub(changePubSub),
  });
});

export const layer = Layer.effect(PoolHealthTracker, makePoolHealthTracker);
