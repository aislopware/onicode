import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The Rust hub only guarded exclusivity in memory; end any duplicate it left so the
  // unique index can be built. The newest active lease per device survives.
  yield* sql`
    CREATE TEMP TABLE farm_duplicate_leases AS
    SELECT l.id, l.device_id FROM leases l
    WHERE l.ended_at IS NULL AND EXISTS (
      SELECT 1 FROM leases n
      WHERE n.device_id = l.device_id AND n.ended_at IS NULL
        AND (n.created_at > l.created_at OR (n.created_at = l.created_at AND n.rowid > l.rowid))
    )
  `;
  yield* sql`
    INSERT INTO audit (ts, principal, action, device_id, lease_id, detail)
    SELECT CAST(strftime('%s', 'now') AS INTEGER), 'system', 'lease.abandoned', device_id, id,
           'abandoned; duplicate active lease'
    FROM farm_duplicate_leases
  `;
  yield* sql`
    UPDATE leases SET ended_at = CAST(strftime('%s', 'now') AS INTEGER), end_reason = 'abandoned'
    WHERE id IN (SELECT id FROM farm_duplicate_leases)
  `;
  yield* sql`DROP TABLE farm_duplicate_leases`;

  yield* sql`CREATE UNIQUE INDEX leases_one_active_per_device ON leases(device_id) WHERE ended_at IS NULL`;

  yield* sql`
    CREATE TABLE agent_drain (
      agent_id  TEXT PRIMARY KEY,
      note      TEXT,
      ts        INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE handover_tokens (
      token_sha256  TEXT PRIMARY KEY,
      lease_id      TEXT NOT NULL,
      principal     TEXT NOT NULL,
      expires_at    INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX handover_tokens_lease ON handover_tokens(lease_id)`;
  yield* sql`
    CREATE TABLE idempotency_keys (
      key         TEXT PRIMARY KEY,
      lease_id    TEXT NOT NULL,
      expires_at  INTEGER NOT NULL
    )
  `;
});
