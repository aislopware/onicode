import { it } from "@effect/vitest";
import type { ServerProviderUsageWindow } from "@onicode/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { describe, expect } from "vite-plus/test";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  type AccountFailureKind,
  PoolHealthTracker,
  layer as trackerLayer,
} from "./PoolHealthTracker.ts";

const T0 = Date.parse("2026-12-22T09:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ID = "account:antigravity:family@gmail.com";
const SCOPE = "gemini";

const withTracker = <A, E>(
  test: (tracker: PoolHealthTracker["Service"]) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    return yield* test(yield* PoolHealthTracker);
  }).pipe(Effect.provide(trackerLayer));

const fail = (
  tracker: PoolHealthTracker["Service"],
  kind: AccountFailureKind,
  atMs: number,
  options: { readonly resetAtMs?: number; readonly model?: string } = {},
) =>
  TestClock.setTime(atMs).pipe(
    Effect.andThen(
      tracker
        .recordFailure({ identityKey: ID, scope: SCOPE, kind, failedAtMs: atMs, ...options })
        .pipe(Effect.map(({ mark }) => mark)),
    ),
  );

const isClosed = (tracker: PoolHealthTracker["Service"], atMs: number, scope = SCOPE) =>
  tracker
    .getHealthView({ scope, nowMs: atMs })
    .pipe(Effect.map((view) => view.get(ID)?.state === "closed"));

const window = (usedPercent: number, resetsAtMs: number): ServerProviderUsageWindow =>
  ({
    id: "gemini-5h",
    label: "5-hour",
    kind: "session",
    usedPercent,
    resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetsAtMs)),
  }) as ServerProviderUsageWindow;

describe("PoolHealthTracker", () => {
  it.effect("closes a spent account until its reset and then opens it by itself", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "quota", T0, { resetAtMs: T0 + 2 * HOUR });
        expect(yield* isClosed(tracker, T0 + HOUR)).toBe(true);
        expect(yield* isClosed(tracker, T0 + HOUR, "3p")).toBe(false);
        // No probe, canary or completed run is needed.
        expect(yield* isClosed(tracker, T0 + 2 * HOUR)).toBe(false);
        expect(yield* tracker.getSummariesForIdentity(ID, T0 + 2 * HOUR)).toEqual([]);
      }),
    ),
  );

  it.effect("never reopens or shortens a closed account when another failure follows", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        const until = T0 + 48 * HOUR;
        yield* fail(tracker, "quota", T0, { resetAtMs: until });
        yield* fail(tracker, "quota", T0 + MINUTE, { resetAtMs: T0 + HOUR });
        yield* fail(tracker, "quota", T0 + 2 * MINUTE);
        yield* fail(tracker, "limit", T0 + 3 * MINUTE);
        yield* fail(tracker, "limit", T0 + 4 * MINUTE);
        const mark = yield* tracker.getMark(ID, SCOPE);
        expect(mark).toMatchObject({ kind: "quota_hard", untilMs: until, strikes: 1 });
      }),
    ),
  );

  it.effect("records one failure once, however often it is reported", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        const first = yield* fail(tracker, "quota", T0);
        yield* TestClock.setTime(T0 + 20 * MINUTE);
        // The recovery sweep reports the same run again after the mark ran out.
        const { mark: again } = yield* tracker.recordFailure({
          identityKey: ID,
          scope: SCOPE,
          kind: "quota",
          failedAtMs: T0,
        });
        expect(again).toBe(first);
        expect(yield* isClosed(tracker, T0 + 20 * MINUTE)).toBe(false);
      }),
    ),
  );

  it.effect("backs off longer each time an account refuses again after its reset", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        let at = T0;
        const waits: Array<number> = [];
        for (let i = 0; i < 6; i += 1) {
          // Its reported reset has already passed every time.
          const mark = yield* fail(tracker, "quota", at, { resetAtMs: at - 1 });
          waits.push((mark.untilMs! - at) / MINUTE);
          at = mark.untilMs! + 1;
        }
        expect(waits).toEqual([1, 2, 4, 8, 15, 15]);
      }),
    ),
  );

  it.effect("closes an account for a 429 only when it repeats", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "limit", T0);
        // Parallel runs and the first quick retry are the same event.
        yield* fail(tracker, "limit", T0 + 1_000);
        yield* fail(tracker, "limit", T0 + 6_000);
        expect(yield* isClosed(tracker, T0 + 6_000)).toBe(false);
        yield* fail(tracker, "limit", T0 + 66_000);
        expect(yield* tracker.getMark(ID, SCOPE)).toMatchObject({
          kind: "quota_soft",
          untilMs: T0 + 66_000 + 15 * MINUTE,
        });
        // An hour later a single 429 is a new event.
        yield* fail(tracker, "limit", T0 + HOUR);
        expect(yield* isClosed(tracker, T0 + HOUR)).toBe(false);
        // So is one after a run that completed in between.
        yield* TestClock.setTime(T0 + HOUR + 2 * MINUTE);
        yield* tracker.recordSuccess({
          identityKey: ID,
          scope: SCOPE,
          runStartedAtMs: T0 + HOUR + MINUTE,
        });
        yield* fail(tracker, "limit", T0 + HOUR + 3 * MINUTE);
        expect(yield* isClosed(tracker, T0 + HOUR + 3 * MINUTE)).toBe(false);
      }),
    ),
  );

  it.effect("a refusal from while the account was closed does not close it again later", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "quota", T0, { model: "other" });
        yield* TestClock.setTime(T0 + 16 * MINUTE);
        yield* tracker.recordFailure({
          identityKey: ID,
          scope: SCOPE,
          kind: "quota",
          failedAtMs: T0 + 14 * MINUTE,
        });
        expect(yield* isClosed(tracker, T0 + 16 * MINUTE)).toBe(false);
      }),
    ),
  );

  it.effect("a 429 from while the account was closed does not close it again once it opens", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "limit", T0);
        yield* fail(tracker, "limit", T0 + MINUTE);
        yield* fail(tracker, "limit", T0 + 13 * MINUTE);
        yield* TestClock.setTime(T0 + 16 * MINUTE);
        yield* tracker.recordFailure({
          identityKey: ID,
          scope: SCOPE,
          kind: "limit",
          failedAtMs: T0 + 13 * MINUTE,
        });
        expect(yield* isClosed(tracker, T0 + 16 * MINUTE)).toBe(false);
      }),
    ),
  );

  it.effect("a spent plan closes the account even when a parallel 429 is recorded first", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        const until = T0 + 3 * HOUR;
        const report = (kind: "limit" | "quota", failedAtMs: number, resetAtMs?: number) =>
          tracker.recordFailure({ identityKey: ID, scope: SCOPE, kind, failedAtMs, resetAtMs });
        yield* report("limit", T0);
        yield* report("quota", T0 - 5, until);
        expect(yield* tracker.getMark(ID, SCOPE)).toMatchObject({
          kind: "quota_hard",
          untilMs: until,
        });
        // A refusal without a reset must not hide the reset another run was given.
        yield* report("quota", T0 - 6, until + HOUR);
        expect(yield* tracker.getMark(ID, SCOPE)).toMatchObject({ untilMs: until + HOUR });
        expect(yield* report("quota", T0 - 6, until + HOUR)).toMatchObject({ changed: false });
      }),
    ),
  );

  it.effect("opens after a run that started later completes, and not for an older run", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "quota", T0, { resetAtMs: T0 + 5 * HOUR });
        yield* fail(tracker, "auth", T0);
        const success = (runStartedAtMs: number) =>
          tracker.recordSuccess({ identityKey: ID, scope: SCOPE, runStartedAtMs });
        expect(yield* success(T0 - MINUTE)).toBe(false);
        expect(yield* isClosed(tracker, T0 + MINUTE)).toBe(true);
        expect(yield* success(T0 + MINUTE)).toBe(true);
        expect(yield* isClosed(tracker, T0 + MINUTE)).toBe(false);
        expect(yield* tracker.getMark(ID, SCOPE)).toMatchObject({ strikes: 0, untilMs: null });
      }),
    ),
  );

  it.effect("a mark lifted early stays lifted when a sweep reports the same failure again", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        const failure = {
          identityKey: ID,
          scope: SCOPE,
          kind: "quota",
          failedAtMs: T0,
          resetAtMs: T0 + 3 * HOUR,
        } as const;
        yield* tracker.recordFailure(failure);
        const now = T0 + 12 * MINUTE;
        yield* TestClock.setTime(now);
        yield* tracker.recordUsageObservation({
          identityKey: ID,
          scope: SCOPE,
          checkedAtMs: now,
          windows: [window(10, T0 + 3 * HOUR)],
        });
        expect(yield* isClosed(tracker, now)).toBe(false);
        expect(yield* tracker.recordFailure(failure)).toMatchObject({ changed: false });
        expect(yield* isClosed(tracker, now)).toBe(false);
      }),
    ),
  );

  it.effect("lifts a wrong quota mark once from a clearly newer clean reading", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        const reset = T0 + 100 * HOUR;
        const observe = (atMs: number, usedPercent: number) =>
          TestClock.setTime(atMs).pipe(
            Effect.andThen(
              tracker.recordUsageObservation({
                identityKey: ID,
                scope: SCOPE,
                checkedAtMs: atMs,
                windows: [window(usedPercent, reset)],
              }),
            ),
          );
        yield* fail(tracker, "quota", T0, { resetAtMs: reset });
        // A usage page lags the refusal, so one read right after it proves nothing.
        expect(yield* observe(T0 + 5 * MINUTE, 40)).toBe(false);
        expect(yield* observe(T0 + 11 * MINUTE, 95)).toBe(false);
        expect(yield* observe(T0 + 12 * MINUTE, 40)).toBe(true);
        expect(yield* isClosed(tracker, T0 + 12 * MINUTE)).toBe(false);
        // The account refused again: its deadline decides from now on.
        yield* fail(tracker, "quota", T0 + 13 * MINUTE, { resetAtMs: reset });
        expect(yield* observe(T0 + 60 * MINUTE, 40)).toBe(false);
        expect(yield* isClosed(tracker, T0 + 60 * MINUTE)).toBe(true);
      }),
    ),
  );

  it.effect("closes one missing model without closing its account, and only for a while", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "model_unavailable", T0, { model: "gemini-4-neon" });
        const view = yield* tracker.getHealthView({ scope: SCOPE, nowMs: T0 + MINUTE });
        expect(view.get(ID)).toMatchObject({ state: "open" });
        expect(view.get(ID)?.unavailableModels?.has("gemini-4-neon")).toBe(true);
        const later = yield* tracker.getHealthView({ scope: SCOPE, nowMs: T0 + 16 * MINUTE });
        expect(later.get(ID)).toBeUndefined();
      }),
    ),
  );

  it.effect("clears a login mark after sign-in, and otherwise tries again by itself", () =>
    withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "auth", T0);
        const view = yield* tracker.getHealthView({ scope: "3p", nowMs: T0 + MINUTE });
        expect(view.get(ID)).toMatchObject({ state: "closed", authBroken: true });
        expect(yield* isClosed(tracker, T0 + 15 * MINUTE)).toBe(false);
        yield* fail(tracker, "auth", T0 + 15 * MINUTE);
        expect(yield* isClosed(tracker, T0 + 40 * MINUTE)).toBe(true);
        expect(yield* tracker.clearAuth(ID)).toBe(true);
        expect(yield* isClosed(tracker, T0 + 40 * MINUTE)).toBe(false);
      }),
    ),
  );

  it.effect("reading an account's marks, which every status reading does, leaves no span", () => {
    const spans: Array<string> = [];
    const tracer = Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    return withTracker((tracker) =>
      Effect.gen(function* () {
        yield* fail(tracker, "quota", T0);
        spans.length = 0;
        expect(yield* tracker.getSummariesForIdentity(ID)).toHaveLength(1);
        expect(spans).toEqual([]);
      }),
    ).pipe(Effect.withTracer(tracer));
  });

  it.effect("forgets marks a month past their deadline at boot", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = T0 + 60 * 24 * HOUR;
      yield* TestClock.setTime(now);
      const insert = (id: string, updatedMs: number, untilMs: number | null) => sql`
        INSERT INTO provider_pool_health_marks (
          identity_key, scope, state, kind, marked_at_ms, until_ms, strikes, epoch,
          last_probe_started_at_ms, updated_at_ms
        ) VALUES (${id}, ${SCOPE}, 'closed', 'quota_hard', ${updatedMs}, ${untilMs}, 1, 0, NULL, ${updatedMs})
      `;
      yield* insert("removed", T0, T0 + HOUR);
      yield* insert("still-closed", T0, now + HOUR);
      yield* insert("recent", now - HOUR, now - HOUR);
      yield* PoolHealthTracker.pipe(Effect.provide(trackerLayer));
      const rows = yield* sql`SELECT identity_key FROM provider_pool_health_marks ORDER BY 1`;
      expect(rows.map((row) => row.identity_key)).toEqual(["recent", "still-closed"]);
    }).pipe(Effect.provide(Layer.fresh(SqlitePersistence.layerMemory))),
  );

  it.effect("an old failure reported again after a restart does not close a proven account", () =>
    Effect.gen(function* () {
      const failure = { identityKey: ID, scope: SCOPE, kind: "quota", failedAtMs: T0 } as const;
      yield* TestClock.setTime(T0);
      yield* Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        yield* tracker.recordFailure(failure);
        yield* TestClock.setTime(T0 + 20 * MINUTE);
        yield* tracker.recordSuccess({
          identityKey: ID,
          scope: SCOPE,
          runStartedAtMs: T0 + 16 * MINUTE,
        });
      }).pipe(Effect.provide(trackerLayer));
      yield* Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        expect(yield* tracker.recordFailure(failure)).toMatchObject({ changed: false });
        // Without any mark, the time it stays closed still counts from the refusal.
        yield* tracker.recordFailure({ ...failure, scope: "3p" });
        expect(yield* isClosed(tracker, T0 + 20 * MINUTE)).toBe(false);
        expect(yield* isClosed(tracker, T0 + 20 * MINUTE, "3p")).toBe(false);
      }).pipe(Effect.provide(trackerLayer));
    }).pipe(Effect.provide(Layer.fresh(SqlitePersistence.layerMemory))),
  );

  it.effect("keeps marks across a restart and drops crash marks of older versions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* TestClock.setTime(T0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const tracker = yield* PoolHealthTracker;
          yield* fail(tracker, "quota", T0, { resetAtMs: T0 + 5 * HOUR });
        }).pipe(Effect.provide(trackerLayer)),
      );
      const insert = (scope: string, state: string, kind: string, untilMs: number | null) => sql`
        INSERT INTO provider_pool_health_marks (
          identity_key, scope, state, kind, marked_at_ms, until_ms, strikes, epoch,
          last_probe_started_at_ms, updated_at_ms
        ) VALUES (${ID}, ${scope}, ${state}, ${kind}, ${T0}, ${untilMs}, 2, 3, NULL, ${T0})
      `;
      yield* insert("*:crash", "closed", "spawn_crash", T0 + 5 * HOUR);
      yield* insert("*:circuit", "closed", "circuit_open", T0 + 5 * HOUR);
      yield* insert("3p", "unproven", "quota_hard", T0 + 5 * HOUR);
      yield* Effect.gen(function* () {
        const tracker = yield* PoolHealthTracker;
        expect(yield* isClosed(tracker, T0 + HOUR)).toBe(true);
        expect(yield* isClosed(tracker, T0 + HOUR, "3p")).toBe(false);
        expect((yield* tracker.listMarks()).map((mark) => mark.scope).toSorted()).toEqual([
          "3p",
          SCOPE,
        ]);
      }).pipe(Effect.provide(trackerLayer));
    }).pipe(Effect.provide(Layer.fresh(SqlitePersistence.layerMemory))),
  );
});
