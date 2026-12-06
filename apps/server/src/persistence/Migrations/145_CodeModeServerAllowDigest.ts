import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The digest of the server config a thread allow was given for; a row whose config moved is dropped.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE code_mode_server_allows ADD COLUMN config_digest TEXT`;
});
