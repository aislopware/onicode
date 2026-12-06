import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS plugins (
      plugin_id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      record_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  // Provider installs the user removed here, so a scan does not import them again.
  yield* sql`
    CREATE TABLE IF NOT EXISTS plugin_native_dismissals (
      native_key TEXT PRIMARY KEY,
      dismissed_at TEXT NOT NULL
    )
  `;
});
