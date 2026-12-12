import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Deferred overnight / unattended secret approval requests that survive terminal runs and server restarts.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE deferred_secret_requests (
      request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      turn_item_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      label TEXT NOT NULL,
      tier TEXT NOT NULL,
      target_hosts_json TEXT NOT NULL,
      broker_request_id TEXT,
      signed_descriptor_b64 TEXT,
      status TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX idx_deferred_secret_requests_status_expires
      ON deferred_secret_requests(status, expires_at)
  `;
  yield* sql`
    CREATE INDEX idx_deferred_secret_requests_thread_item
      ON deferred_secret_requests(thread_id, turn_item_id)
  `;
});
