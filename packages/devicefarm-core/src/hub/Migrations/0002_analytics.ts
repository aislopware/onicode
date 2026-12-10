import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE ship_cursor (
      sink     TEXT PRIMARY KEY,
      last_id  INTEGER NOT NULL
    )
  `;
  yield* sql`CREATE INDEX leases_created ON leases(created_at)`;
  yield* sql`CREATE INDEX leases_ended ON leases(ended_at)`;
  yield* sql`CREATE INDEX audit_action ON audit(action, ts)`;
});
