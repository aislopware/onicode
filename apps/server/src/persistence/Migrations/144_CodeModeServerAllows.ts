import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Upstream MCP servers a user allowed code-mode scripts to call in one thread without a card.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE code_mode_server_allows (
      thread_id TEXT NOT NULL,
      server TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, server)
    )
  `;
});
