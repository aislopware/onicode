import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Empty worktree launches whose setup failed, so a restart still blocks dispatching into the project root.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE worktree_setup_failures (
      thread_id TEXT PRIMARY KEY,
      detail TEXT NOT NULL
    )
  `;
});
