import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Sticky project-to-repository bindings for synced repo settings, memory, and instructions.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE repo_bindings (
      project_id TEXT PRIMARY KEY,
      repo_scope_key TEXT NOT NULL,
      bound_via TEXT NOT NULL,
      bound_at TEXT NOT NULL,
      remote_url_at_bind TEXT
    )
  `;
  yield* sql`
    CREATE INDEX repo_bindings_scope_key_idx
      ON repo_bindings(repo_scope_key)
  `;
});
