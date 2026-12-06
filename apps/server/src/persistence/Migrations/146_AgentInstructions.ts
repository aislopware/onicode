import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The user's standing instructions for agents, and which text each provider conversation last saw.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE agent_instructions (
      scope_key TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE agent_instruction_deliveries (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      native_thread_id TEXT,
      run_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      delivered_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX agent_instruction_deliveries_thread_idx
      ON agent_instruction_deliveries(thread_id)
  `;
});
