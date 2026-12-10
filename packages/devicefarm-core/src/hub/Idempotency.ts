import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { LeaseStore } from "./LeaseStore.ts";
import type { LeaseRow } from "./model.ts";
import { nowSeconds } from "./util.ts";

export const IDEMPOTENCY_TTL_SECS = 3600;

/** `"{principal}:{key}"` for a usable `Idempotency-Key` header value. */
export const idempotencyKey = (
  principal: string,
  header: string | undefined,
): string | undefined => {
  const trimmed = header?.trim();
  if (trimmed === undefined || trimmed === "" || new TextEncoder().encode(trimmed).length > 128) {
    return undefined;
  }
  return `${principal}:${trimmed}`;
};

/**
 * `POST /v1/leases` replay. A key maps to the lease its first successful request created, for an
 * hour. Concurrent requests with one key wait for the first instead of allocating twice; a
 * failed or interrupted first request stores nothing and the next one runs.
 */
export class Idempotency extends Context.Service<
  Idempotency,
  {
    readonly run: <E, R>(
      key: string,
      create: Effect.Effect<LeaseRow, E, R>,
    ) => Effect.Effect<LeaseRow, E, R>;
  }
>()("@onicode/devicefarm-core/hub/Idempotency") {
  static readonly layer = Layer.effect(
    Idempotency,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* LeaseStore;
      const inflight = new Map<string, Deferred.Deferred<void>>();

      const replay = Effect.fn("Idempotency.replay")(function* (key: string) {
        const now = yield* nowSeconds;
        yield* sql`DELETE FROM idempotency_keys WHERE expires_at <= ${now}`;
        const rows = yield* sql<{ readonly lease_id: string }>`
          SELECT lease_id FROM idempotency_keys WHERE key = ${key}
        `;
        const leaseId = rows[0]?.lease_id;
        return leaseId === undefined ? undefined : yield* store.get(leaseId);
      }, Effect.orDie);

      const remember = Effect.fn("Idempotency.remember")(function* (key: string, leaseId: string) {
        const now = yield* nowSeconds;
        yield* sql`
          INSERT INTO idempotency_keys (key, lease_id, expires_at)
          VALUES (${key}, ${leaseId}, ${now + IDEMPOTENCY_TTL_SECS})
          ON CONFLICT(key) DO UPDATE SET lease_id = excluded.lease_id, expires_at = excluded.expires_at
        `;
      }, Effect.orDie);

      const run = <E, R>(key: string, create: Effect.Effect<LeaseRow, E, R>) => {
        const attempt: Effect.Effect<LeaseRow, E, R> = Effect.suspend(() => {
          const pending = inflight.get(key);
          if (pending !== undefined) return Effect.andThen(Deferred.await(pending), attempt);
          const mine = Deferred.makeUnsafe<void>();
          inflight.set(key, mine);
          return Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const existing = yield* restore(replay(key));
              if (existing !== undefined) return existing;
              const lease = yield* restore(create);
              yield* remember(key, lease.id);
              return lease;
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                inflight.delete(key);
                Deferred.doneUnsafe(mine, Effect.void);
              }),
            ),
          );
        });
        return attempt;
      };

      return Idempotency.of({ run });
    }),
  );
}
