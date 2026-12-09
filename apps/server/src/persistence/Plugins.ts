import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

import {
  PluginFormat,
  PluginId,
  PluginSource,
  PluginSurfaces,
  PluginSyncedFrom,
  PluginUserConfigField,
  SecretReference,
} from "@onicode/contracts";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

const NamedPath = Schema.Struct({ name: Schema.String, dir: Schema.String });
const NamedFile = Schema.Struct({ name: Schema.String, file: Schema.String });
const HookGroup = Schema.Struct({
  matcher: Schema.optionalKey(Schema.String),
  hooks: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
});

/** What sessions need from the installed copy, read once at install. */
export const PluginSessionData = Schema.Struct({
  manifestPath: Schema.optionalKey(Schema.String),
  manifestHasMcp: Schema.Boolean,
  skills: Schema.Array(NamedPath),
  commands: Schema.Array(NamedFile),
  mcpFiles: Schema.Array(Schema.String),
  mcpServers: Schema.Array(
    Schema.Struct({ name: Schema.String, config: Schema.Record(Schema.String, Schema.Unknown) }),
  ),
  claudeHooks: Schema.Record(Schema.String, Schema.Array(HookGroup)),
  ruleFiles: Schema.Array(Schema.String),
});
export type PluginSessionData = typeof PluginSessionData.Type;

export const PluginRecord = Schema.Struct({
  id: PluginId,
  name: Schema.String,
  version: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  format: PluginFormat,
  source: PluginSource,
  commit: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean,
  /** The installed copy is `installed/<id>/<contentHash>`. */
  contentHash: Schema.String,
  surfaces: PluginSurfaces,
  executables: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  userConfigFields: Schema.Array(PluginUserConfigField),
  /** Values of settings that are not sensitive. */
  config: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
  ),
  /** Sensitive settings whose values are in the server's secret store. */
  storedSecrets: Schema.Array(Schema.String),
  /** Sensitive settings backed by a SecretProvider reference instead of raw local storage. */
  secretReferences: Schema.optionalKey(Schema.Record(Schema.String, SecretReference)),
  /** Provenance when installed through a Sync Profile (keeps `PluginSource` closed). */
  syncedFrom: Schema.optionalKey(PluginSyncedFrom),
  /** Whether a native-imported plugin is explicitly shared with synced machines. */
  shareWithMachines: Schema.optionalKey(Schema.Boolean),
  /** True when installed via Sync Profile approval (eligible for synced tombstone removal). */
  syncOwned: Schema.optionalKey(Schema.Boolean),
  session: PluginSessionData,
  installedAt: Schema.String,
  updatedAt: Schema.String,
});
export type PluginRecord = typeof PluginRecord.Type;

const RecordRow = Schema.Struct({ record: Schema.fromJsonString(PluginRecord) });

export type PluginRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export class PluginRepository extends Context.Service<
  PluginRepository,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<PluginRecord>, PluginRepositoryError>;
    readonly put: (record: PluginRecord) => Effect.Effect<void, PluginRepositoryError>;
    readonly remove: (id: PluginId) => Effect.Effect<void, PluginRepositoryError>;
    readonly listDismissed: () => Effect.Effect<ReadonlyArray<string>, PluginRepositoryError>;
    readonly setDismissed: (
      nativeKey: string,
      dismissedAt: string | null,
    ) => Effect.Effect<void, PluginRepositoryError>;
  }
>()("onicode/persistence/Plugins/PluginRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: RecordRow,
    execute: () => sql`SELECT record_json AS "record" FROM plugins ORDER BY name`,
  });
  const encode = Schema.encodeEffect(Schema.fromJsonString(PluginRecord));
  const sqlError = (operation: string) => (cause: unknown) =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError("PluginRecord", cause)
      : new PersistenceSqlError({ operation, cause });

  return PluginRepository.of({
    list: Effect.fn("PluginRepository.list")(function* () {
      const rows = yield* listRows(undefined).pipe(Effect.mapError(sqlError("listPlugins")));
      return rows.map((row) => row.record);
    }),
    put: Effect.fn("PluginRepository.put")(function* (record) {
      const json = yield* encode(record).pipe(
        Effect.mapError((cause) => PersistenceDecodeError.fromSchemaError("PluginRecord", cause)),
      );
      yield* sql`
        INSERT INTO plugins (plugin_id, name, record_json, created_at, updated_at)
        VALUES (${record.id}, ${record.name}, ${json}, ${record.installedAt}, ${record.updatedAt})
        ON CONFLICT (plugin_id) DO UPDATE SET
          name = excluded.name,
          record_json = excluded.record_json,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(sqlError("putPlugin")));
    }),
    remove: Effect.fn("PluginRepository.remove")(function* (id) {
      yield* sql`DELETE FROM plugins WHERE plugin_id = ${id}`.pipe(
        Effect.mapError(sqlError("removePlugin")),
      );
    }),
    listDismissed: Effect.fn("PluginRepository.listDismissed")(function* () {
      const rows = yield* sql<{ readonly native_key: string }>`
        SELECT native_key FROM plugin_native_dismissals ORDER BY native_key
      `.pipe(Effect.mapError(sqlError("listPluginDismissals")));
      return rows.map((row) => row.native_key);
    }),
    setDismissed: Effect.fn("PluginRepository.setDismissed")(function* (nativeKey, dismissedAt) {
      yield* (
        dismissedAt === null
          ? sql`DELETE FROM plugin_native_dismissals WHERE native_key = ${nativeKey}`
          : sql`
              INSERT INTO plugin_native_dismissals (native_key, dismissed_at)
              VALUES (${nativeKey}, ${dismissedAt})
              ON CONFLICT (native_key) DO UPDATE SET dismissed_at = excluded.dismissed_at
            `
      ).pipe(Effect.mapError(sqlError("setPluginDismissal")));
    }),
  });
});

export const layer = Layer.effect(PluginRepository, make);
