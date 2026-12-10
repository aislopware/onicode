import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { nowSeconds, randomToken, sha256Hex } from "./util.ts";

export interface HandoverToken {
  readonly lease_id: string;
  readonly principal: string;
  readonly expires_at: number;
}

/** Single-lease bearer tokens from `POST /v1/leases/:id/handover`, stored by SHA-256. */
export class HandoverTokens extends Context.Service<
  HandoverTokens,
  {
    readonly mint: (leaseId: string, principal: string, expiresAt: number) => Effect.Effect<string>;
    /** The live token with this hash; expired tokens are pruned first. */
    readonly lookup: (tokenSha256: string) => Effect.Effect<HandoverToken | undefined>;
    readonly dropLease: (leaseId: string) => Effect.Effect<void>;
  }
>()("@onicode/devicefarm-core/hub/HandoverTokens") {
  static readonly layer = Layer.effect(
    HandoverTokens,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return HandoverTokens.of({
        mint: Effect.fn("HandoverTokens.mint")(function* (
          leaseId: string,
          principal: string,
          expiresAt: number,
        ) {
          const token = randomToken(32);
          yield* sql`
            INSERT INTO handover_tokens ${sql.insert({
              token_sha256: sha256Hex(token),
              lease_id: leaseId,
              principal,
              expires_at: expiresAt,
            })}
          `;
          return token;
        }, Effect.orDie),
        lookup: Effect.fn("HandoverTokens.lookup")(function* (tokenSha256: string) {
          const now = yield* nowSeconds;
          yield* sql`DELETE FROM handover_tokens WHERE expires_at <= ${now}`;
          const rows = yield* sql<HandoverToken>`
            SELECT lease_id, principal, expires_at FROM handover_tokens WHERE token_sha256 = ${tokenSha256}
          `;
          return rows[0];
        }, Effect.orDie),
        dropLease: Effect.fn("HandoverTokens.dropLease")((leaseId: string) =>
          sql`DELETE FROM handover_tokens WHERE lease_id = ${leaseId}`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        ),
      });
    }),
  );
}
