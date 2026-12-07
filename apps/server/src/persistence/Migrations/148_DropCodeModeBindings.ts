import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Code mode keeps no saved values, functions or packages between scripts: only the call journal
// (`code_mode_calls`) stays. Their indexes go with the tables; orphaned blobs go in the next sweep.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE IF EXISTS code_mode_values`;
  yield* sql`DROP TABLE IF EXISTS code_mode_decls`;
  yield* sql`DROP TABLE IF EXISTS code_mode_packages`;
  yield* sql`DROP TABLE IF EXISTS code_mode_forks`;
  yield* sql`DROP TABLE IF EXISTS code_mode_commit_seqs`;
});
