import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Removes retired `secretReferences` keys from stored plugin records after dropping
 * the legacy 1Password / Bitwarden CLI secret-provider integrations.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE plugins
    SET record_json = json_remove(record_json, '$.secretReferences')
    WHERE json_type(record_json, '$.secretReferences') IS NOT NULL
  `;
});
