import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import type { Affinity } from "./Choose.ts";
import type { LeaseRow } from "./model.ts";
import type { Span } from "./Stats.ts";

export interface ListLeasesQuery {
  readonly all: boolean;
  readonly limit: number;
  readonly from: number | null;
  readonly to: number | null;
  readonly principal: string | null;
  readonly device: string | null;
}

/** The `leases` and `affinity` SQL; a database failure is a defect. */
export class LeaseStore extends Context.Service<
  LeaseStore,
  {
    readonly get: (id: string) => Effect.Effect<LeaseRow | undefined>;
    readonly activeForDevice: (deviceId: string) => Effect.Effect<LeaseRow | undefined>;
    readonly active: Effect.Effect<ReadonlyArray<LeaseRow>>;
    /** Device id → principal of its active lease. */
    readonly activeHolders: Effect.Effect<ReadonlyMap<string, string>>;
    readonly activeCount: (principal: string) => Effect.Effect<number>;
    readonly endedAt: (
      id: string,
    ) => Effect.Effect<{ readonly endedAt: number | null } | undefined>;
    readonly insert: (row: LeaseRow) => Effect.Effect<void>;
    readonly setAgentDeviceToken: (
      id: string,
      token: string,
      options: { readonly onlyActive: boolean },
    ) => Effect.Effect<void>;
    /** Atomically verifies the lease is still active and writes `agent_device_token` when non-null. */
    readonly commitPrepared: (
      id: string,
      token: string | null,
    ) => Effect.Effect<LeaseRow | undefined>;
    readonly setExpiry: (id: string, expiresAt: number) => Effect.Effect<void>;
    readonly due: (now: number) => Effect.Effect<ReadonlyArray<LeaseRow>>;
    readonly list: (
      query: ListLeasesQuery,
      caller: string,
      now: number,
    ) => Effect.Effect<ReadonlyArray<LeaseRow>>;
    readonly activeByRun: (
      runId: string,
      principal: string | null,
    ) => Effect.Effect<ReadonlyArray<LeaseRow>>;
    /** At most two of `principal`'s active agent-device leases, newest first. */
    readonly activeAgentDeviceLeases: (principal: string) => Effect.Effect<ReadonlyArray<LeaseRow>>;
    readonly activeWithAgentDeviceToken: Effect.Effect<ReadonlyArray<LeaseRow>>;
    readonly affinitySince: (horizon: number) => Effect.Effect<ReadonlyArray<Affinity>>;
    readonly usageSpans: (
      from: number,
      to: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<Span>>;
  }
>()("@onicode/devicefarm-core/hub/LeaseStore") {
  static readonly layer = Layer.effect(
    LeaseStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const first = <A>(rows: ReadonlyArray<A>) => rows[0];

      return LeaseStore.of({
        get: Effect.fn("LeaseStore.get")((id: string) =>
          sql<LeaseRow>`SELECT * FROM leases WHERE id = ${id}`.pipe(
            Effect.map(first),
            Effect.orDie,
          ),
        ),
        activeForDevice: Effect.fn("LeaseStore.activeForDevice")((deviceId: string) =>
          sql<LeaseRow>`SELECT * FROM leases WHERE device_id = ${deviceId} AND ended_at IS NULL`.pipe(
            Effect.map(first),
            Effect.orDie,
          ),
        ),
        active: sql<LeaseRow>`SELECT * FROM leases WHERE ended_at IS NULL`.pipe(Effect.orDie),
        activeHolders: sql<{ readonly device_id: string; readonly principal: string }>`
          SELECT device_id, principal FROM leases WHERE ended_at IS NULL
        `.pipe(
          Effect.map((rows) => new Map(rows.map((row) => [row.device_id, row.principal] as const))),
          Effect.orDie,
        ),
        activeCount: Effect.fn("LeaseStore.activeCount")((principal: string) =>
          sql<{ readonly n: number }>`
            SELECT COUNT(*) AS n FROM leases WHERE principal = ${principal} AND ended_at IS NULL
          `.pipe(
            Effect.map((rows) => Number(rows[0]?.n ?? 0)),
            Effect.orDie,
          ),
        ),
        endedAt: Effect.fn("LeaseStore.endedAt")((id: string) =>
          sql<{
            readonly ended_at: number | null;
          }>`SELECT ended_at FROM leases WHERE id = ${id}`.pipe(
            Effect.map((rows) => {
              const row = rows[0];
              return row === undefined ? undefined : { endedAt: row.ended_at };
            }),
            Effect.orDie,
          ),
        ),
        insert: Effect.fn("LeaseStore.insert")((row: LeaseRow) =>
          sql`
            INSERT INTO leases ${sql.insert({
              id: row.id,
              device_id: row.device_id,
              principal: row.principal,
              principal_kind: row.principal_kind,
              node_id: row.node_id,
              node_name: row.node_name,
              bound_ip: row.bound_ip,
              purpose: row.purpose,
              options: row.options,
              sticky_hit: row.sticky_hit,
              created_at: row.created_at,
              expires_at: row.expires_at,
            })}
          `.pipe(Effect.asVoid, Effect.orDie),
        ),
        setAgentDeviceToken: Effect.fn("LeaseStore.setAgentDeviceToken")(
          (id: string, token: string, { onlyActive }: { readonly onlyActive: boolean }) =>
            (onlyActive
              ? sql`UPDATE leases SET agent_device_token = ${token} WHERE id = ${id} AND ended_at IS NULL`
              : sql`UPDATE leases SET agent_device_token = ${token} WHERE id = ${id}`
            ).pipe(Effect.asVoid, Effect.orDie),
        ),
        commitPrepared: Effect.fn("LeaseStore.commitPrepared")((id: string, token: string | null) =>
          (token !== null
            ? sql<LeaseRow>`
                  UPDATE leases SET agent_device_token = ${token}
                  WHERE id = ${id} AND ended_at IS NULL
                  RETURNING *
                `
            : sql<LeaseRow>`SELECT * FROM leases WHERE id = ${id} AND ended_at IS NULL`
          ).pipe(Effect.map(first), Effect.orDie),
        ),
        setExpiry: Effect.fn("LeaseStore.setExpiry")((id: string, expiresAt: number) =>
          sql`UPDATE leases SET expires_at = ${expiresAt} WHERE id = ${id}`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        ),
        due: Effect.fn("LeaseStore.due")((now: number) =>
          sql<LeaseRow>`SELECT * FROM leases WHERE ended_at IS NULL AND expires_at <= ${now}`.pipe(
            Effect.orDie,
          ),
        ),
        list: Effect.fn("LeaseStore.list")((query: ListLeasesQuery, caller: string, now: number) =>
          (query.all
            ? sql<LeaseRow>`
                SELECT * FROM leases
                WHERE (${query.from} IS NULL OR COALESCE(ended_at, ${now}) > ${query.from})
                  AND (${query.to} IS NULL OR created_at < ${query.to})
                  AND (${query.principal} IS NULL OR principal = ${query.principal})
                  AND (${query.device} IS NULL OR device_id = ${query.device})
                ORDER BY created_at DESC LIMIT ${query.limit}
              `
            : sql<LeaseRow>`
                SELECT * FROM leases WHERE principal = ${caller}
                ORDER BY ended_at IS NOT NULL, created_at DESC LIMIT ${query.limit}
              `
          ).pipe(Effect.orDie),
        ),
        activeByRun: Effect.fn("LeaseStore.activeByRun")(
          (runId: string, principal: string | null) =>
            (principal === null
              ? sql<LeaseRow>`
                  SELECT * FROM leases WHERE ended_at IS NULL AND json_extract(options, '$.run_id') = ${runId}
                `
              : sql<LeaseRow>`
                  SELECT * FROM leases WHERE ended_at IS NULL AND principal = ${principal}
                    AND json_extract(options, '$.run_id') = ${runId}
                `
            ).pipe(Effect.orDie),
        ),
        activeAgentDeviceLeases: Effect.fn("LeaseStore.activeAgentDeviceLeases")(
          (principal: string) =>
            sql<LeaseRow>`
              SELECT * FROM leases WHERE principal = ${principal} AND ended_at IS NULL
                AND agent_device_token IS NOT NULL
              ORDER BY created_at DESC LIMIT 2
            `.pipe(Effect.orDie),
        ),
        activeWithAgentDeviceToken: sql<LeaseRow>`
          SELECT * FROM leases WHERE ended_at IS NULL AND agent_device_token IS NOT NULL
        `.pipe(Effect.orDie),
        affinitySince: Effect.fn("LeaseStore.affinitySince")((horizon: number) =>
          sql<Affinity>`
            SELECT principal, device_id, last_used, uses FROM affinity WHERE last_used >= ${horizon}
          `.pipe(Effect.orDie),
        ),
        usageSpans: Effect.fn("LeaseStore.usageSpans")((from: number, to: number, now: number) =>
          sql<Span>`
            SELECT device_id, principal, principal_kind, created_at, ended_at, sticky_hit, end_reason
            FROM leases WHERE created_at < ${to} AND COALESCE(ended_at, ${now}) >= ${from}
          `.pipe(Effect.orDie),
        ),
      });
    }),
  );
}
