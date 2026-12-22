import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // restoreColdPayloads ran first and deletes each chunk it wrote back. Whatever is left could not
  // be read, so keep it rather than lose the only copy.
  const [left] = yield* sql<{ readonly chunks: number }>`
    SELECT count(*) AS chunks FROM orchestration_v2_cold_payloads
  `;
  if (left === undefined || left.chunks > 0) return;
  yield* sql`DROP TABLE orchestration_v2_cold_payloads`;
});
