import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Durable non-secret lease metadata for approved zero-exposure Bitwarden broker grants.
// Stores ONLY opaque placeholder env vars, grantId, and expiration timestamps — never real
// secret values or caller tokens (caller tokens stay strictly in server RAM).
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE secret_request_leases (
      thread_id TEXT NOT NULL,
      turn_item_id TEXT NOT NULL,
      grant_id TEXT NOT NULL,
      env_json TEXT NOT NULL,
      expires_at INTEGER,
      saved_at_ms INTEGER NOT NULL,
      PRIMARY KEY (thread_id, turn_item_id)
    )
  `;
  yield* sql`
    CREATE INDEX idx_secret_request_leases_grant_id
      ON secret_request_leases(grant_id)
  `;
  yield* sql`
    CREATE INDEX idx_secret_request_leases_expires_at
      ON secret_request_leases(expires_at, saved_at_ms)
  `;
});
