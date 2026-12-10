import type { AuditEntry } from "@onicode/devicefarm-contracts/views";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { EventBus } from "./EventBus.ts";
import type { Principal } from "./model.ts";
import { nowSeconds } from "./util.ts";

export interface AuditQuery {
  readonly limit?: number | undefined;
  readonly principal?: string | undefined;
  readonly device?: string | undefined;
  readonly lease?: string | undefined;
  readonly action?: string | undefined;
  readonly before?: number | undefined;
  readonly from?: number | undefined;
  readonly to?: number | undefined;
  readonly q?: string | undefined;
}

/** `%x%` for LIKE with `\` as the escape for `\`, `%` and `_`. */
export const likeContains = (text: string): string =>
  `%${text.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;

export class Audit extends Context.Service<
  Audit,
  {
    readonly record: (
      principal: Principal,
      action: string,
      device: string | null,
      lease: string | null,
      detail: string | null,
    ) => Effect.Effect<void>;
    readonly system: (
      action: string,
      device: string | null,
      lease: string | null,
      detail: string | null,
    ) => Effect.Effect<void>;
    readonly list: (query: AuditQuery) => Effect.Effect<ReadonlyArray<AuditEntry>>;
  }
>()("@onicode/devicefarm-core/hub/Audit") {
  static readonly layer = Layer.effect(
    Audit,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* EventBus;

      const insert = Effect.fn("Audit.insert")(function* (row: {
        readonly principal: string;
        readonly node: string | null;
        readonly src_ip: string | null;
        readonly action: string;
        readonly device_id: string | null;
        readonly lease_id: string | null;
        readonly detail: string | null;
      }) {
        const ts = yield* nowSeconds;
        const inserted = yield* sql<{ readonly id: number }>`
          INSERT INTO audit ${sql.insert({ ts, ...row })} RETURNING id
        `;
        const id = inserted[0]?.id;
        if (id !== undefined) {
          yield* events.emit({ type: "audit_added", id: Number(id), action: row.action });
        }
      });

      const logged = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(
          Effect.asVoid,
          Effect.catchCause((cause) => Effect.logError("audit insert", cause)),
        );

      const record = (
        principal: Principal,
        action: string,
        device: string | null,
        lease: string | null,
        detail: string | null,
      ) =>
        logged(
          insert({
            principal: principal.name,
            node: principal.nodeName ?? null,
            src_ip: principal.ip,
            action,
            device_id: device,
            lease_id: lease,
            detail,
          }),
        );

      const system = (
        action: string,
        device: string | null,
        lease: string | null,
        detail: string | null,
      ) =>
        logged(
          insert({
            principal: "system",
            node: null,
            src_ip: null,
            action,
            device_id: device,
            lease_id: lease,
            detail,
          }),
        );

      const list = Effect.fn("Audit.list")(function* (query: AuditQuery) {
        const like = query.q === undefined || query.q === "" ? null : likeContains(query.q);
        const limit = Math.min(Math.max(query.limit ?? 100, 1), 5000);
        const rows = yield* sql<AuditEntry>`
          SELECT id, ts, principal, node, src_ip, action, device_id, lease_id, detail FROM audit
          WHERE (${query.principal ?? null} IS NULL OR principal = ${query.principal ?? null})
            AND (${query.device ?? null} IS NULL OR device_id = ${query.device ?? null})
            AND (${query.lease ?? null} IS NULL OR lease_id = ${query.lease ?? null})
            AND (${query.action ?? null} IS NULL OR action LIKE ${query.action ?? null} || '%')
            AND (${query.before ?? null} IS NULL OR id < ${query.before ?? null})
            AND (${query.from ?? null} IS NULL OR ts >= ${query.from ?? null})
            AND (${query.to ?? null} IS NULL OR ts < ${query.to ?? null})
            AND (${like} IS NULL OR principal LIKE ${like} ESCAPE '\\' OR device_id LIKE ${like} ESCAPE '\\'
                 OR lease_id LIKE ${like} ESCAPE '\\' OR src_ip LIKE ${like} ESCAPE '\\'
                 OR detail LIKE ${like} ESCAPE '\\')
          ORDER BY id DESC LIMIT ${limit}
        `;
        return rows;
      }, Effect.orDie);

      return Audit.of({ record, system, list });
    }),
  );
}
